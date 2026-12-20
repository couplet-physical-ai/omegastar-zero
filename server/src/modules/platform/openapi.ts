//! The platform's management operations (`platform.*`) and their schemas form this module's OpenAPI fragment.
//! The fragment represents the Rust module's `utoipa` document.
//!
//! Handlers validate request schemas from `model.ts`, `apis/manage.ts`, `settings.ts` and `audience.ts`.
//! The `model` helper registers the schemas and writes them as `utoipa` did.
//!
//! `ApiSpec` and `LayoutOp` flatten a `#[serde(flatten)]` member that the generator cannot write.
//! Their request schemas are declared here. Answers without module schemas are declared only for this document.
//! Live config API operations at `/api/v1/x/<slug>` are generated at runtime in `apis/openapi.ts`.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry, type ZodOpenAPIMetadata } from "../../core/index.ts";
import {
  type ApiStatus as ApiStatusType,
  ApiUpdateSchema,
  NewApiSchema,
  type Validation as ValidationType,
  ValidateBodySchema,
} from "./apis/manage.ts";
import type { Change as ChangeType } from "./apis/migrate.ts";
import { ApiSpecBodySchema, type Issue as IssueType } from "./apis/spec.ts";
import { AudienceSchema } from "./audience.ts";
import {
  LayoutInputsSchema,
  LayoutNodeSchema,
  LayoutOpSchema,
  LayoutSchema,
  LayoutWarningSchema,
  MyOverlaySchema,
  OverlayInputSchema,
  OverlayPutSchema,
  OverlaySchema,
  OverlayScopeSchema,
  PlacementSchema,
  SetValuesSchema,
} from "./layout/model.ts";
import {
  BundleUploadSchema,
  ContributedNavSchema,
  ContributedPageSchema,
  ContributedSpaceSchema,
  ContributesSchema,
  ExposeKindSchema,
  ExposeSchema,
  ManifestRemoteSchema,
  ManifestSchema,
  PluginIngestSchema,
  PluginInputSchema,
  PluginPatchSchema,
  PluginPutSchema,
  PluginRemoteSchema,
  PluginStatusSchema,
  PluginSummarySchema,
  PluginVersionSchema,
  RemoteVersionSchema,
  SourceKindSchema,
  VersionSourceSchema,
} from "./plugins/model.ts";
import { type Setting as SettingType, SettingValueSchema } from "./settings.ts";

const registry = new OpenApiRegistry();

// Module schemas in the document

/** The registered copy (written as a `$ref`) of each module schema registered with [`model`] or [`documents`]. */
const refs = new Map<z.ZodType, z.ZodType>();

/** The unregistered copy of each module object registered with [`model`], for a list that inlines it. */
const copies = new Map<z.ZodType, z.ZodType>();

/** Makes `registered`, a declaration of its own, the `$ref` [`documented`] writes for the module schema `schema`. */
function documents(schema: z.ZodType, registered: z.ZodType): z.ZodType {
  refs.set(schema, registered);
  return registered;
}

function isRef(schema: z.ZodType): boolean {
  for (const ref of refs.values()) if (ref === schema) return true;
  return false;
}

/**
 * A member appears as the document writes it. A schema registered with [`model`] becomes its `$ref`.
 * For an `Option<Struct>`, the reference becomes `oneOf: [{ $ref }, { type: null }]`.
 *
 * A `default` becomes plain optional; utoipa wrote no defaults here. Required JSON values stay in `required`.
 * Only wrappers are rebuilt. Leaves keep their serde builders, and core's adapter writes their Rust types.
 * `i64Exact()` becomes an int64 integer.
 */
function documented(schema: z.ZodType): z.ZodType {
  const ref = refs.get(schema);
  if (ref !== undefined) return ref;
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional) {
    return documented(schema.unwrap() as z.ZodType).optional();
  }
  if (schema instanceof z.ZodNullable) return documented(schema.unwrap() as z.ZodType).nullable();
  if (schema instanceof z.ZodArray) return z.array(documented(schema.element as z.ZodType));
  if (schema instanceof z.ZodRecord) {
    return z.record(schema.keyType as z.ZodString, documented(schema.valueType as z.ZodType));
  }
  // core's serde reads `nonoptional` as a plain wrapper; the generator keeps the field in `required`.
  if (schema instanceof z.ZodUnknown) return schema.nonoptional();
  return schema;
}

/** What the document says about a module schema beyond what it validates. */
interface Doc {
  /** The type's doc comment. */
  description?: string;
  /** Field doc comments, by field name. */
  fields?: Record<string, string>;
  /** `HashMap` fields, which utoipa wrote with `propertyNames`. */
  maps?: string[];
  /** Fields the document writes otherwise than [`documented`] does. */
  patch?: Record<string, z.ZodType>;
}

/**
 * Registers `schema` under `name` as the document writes it. Objects get a copy with [`documented`] members.
 * The copy also includes additions in `doc`. Other schemas are registered unchanged.
 * Validation continues to use `schema`.
 */
function model(name: string, schema: z.ZodType, doc: Doc = {}): z.ZodType {
  let copy: z.ZodType = schema;
  if (schema instanceof z.ZodObject) {
    const shape: Record<string, z.ZodType> = {};
    for (const [field, member] of Object.entries(schema.shape as Record<string, z.ZodType>)) {
      let out = doc.patch?.[field] ?? documented(member as z.ZodType);
      const description = doc.fields?.[field];
      const meta: ZodOpenAPIMetadata = description === undefined ? {} : { description };
      if (doc.maps?.includes(field)) out = withMeta(out, map(meta));
      else if (description !== undefined) out = withMeta(out, meta);
      shape[field] = out;
    }
    copy = schema.extend(shape);
    if (doc.description !== undefined) copy = copy.openapi({ description: doc.description });
    copies.set(schema, copy);
  }
  return documents(schema, registry.register(name, copy));
}

/** The unregistered copy of a module object registered with [`model`]. */
function inline(schema: z.ZodType): z.ZodType {
  const copy = copies.get(schema);
  if (copy === undefined) throw new Error("not registered with model()");
  return copy;
}

/** `.openapi(meta)` where utoipa put a field's doc comment: inside `.optional()`, on the `$ref` of an `Option<Struct>`. */
function withMeta(schema: z.ZodType, meta: ZodOpenAPIMetadata): z.ZodType {
  if (schema instanceof z.ZodOptional) return withMeta(schema.unwrap() as z.ZodType, meta).optional();
  if (schema instanceof z.ZodNullable && isRef(schema.unwrap() as z.ZodType)) {
    return (schema.unwrap() as z.ZodType).openapi(meta).nullable();
  }
  return schema.openapi(meta);
}

/** The metadata of a `HashMap`, which utoipa wrote with `propertyNames`. */
function map(meta: ZodOpenAPIMetadata = {}): ZodOpenAPIMetadata {
  return { ...meta, propertyNames: { type: "string" } };
}

/** An opaque JSON object, utoipa's `{"type": "object"}`. */
function object(): z.ZodType<Record<string, unknown>> {
  return z.custom<Record<string, unknown>>((v) => typeof v === "object" && v !== null).openapi({ type: "object" });
}

/** A layout node's child list, described as plain objects so the schema never refers to itself. */
function nodes(): z.ZodType {
  return z.array(object()).optional();
}

/** `Paged<T>`, which utoipa inlined for each `T`. */
function paged(name: string, item: z.ZodType): z.ZodType {
  return registry.register(
    `Paged_${name}`,
    z
      .object({ items: z.array(item), next_cursor: z.string().nullable().optional() })
      .describe('[`Page`] with an `OpenAPI` schema: `{"items": [...], "next_cursor": "..." | null}`.'),
  );
}

// Config APIs

const Sequence = registry.register("Sequence", z.strictObject({
  "format": z.string(),
  "pad": z.int().min(0).openapi({"format":"int32"}).optional(),
  "start": z.int().openapi({"format":"int64"}).optional(),
}).openapi({"description":"A server-assigned number rendered into `format` at `{n}`, zero-padded to `pad` digits."}));

const FieldKind: z.ZodType = registry.register("FieldKind", z.union([
  z.object({
    "type": z.enum(["string"]),
    "max": z.int().min(0).nullable().openapi({"format":"int32"}).optional(),
    "sequence": Sequence.describe("Assigned by the server on create; never sent by clients.").nullish(),
  }),
  z.object({
    "type": z.enum(["text"]),
    "max": z.int().min(0).nullable().openapi({"format":"int32"}).optional(),
  }),
  z.object({
    "type": z.enum(["integer"]),
    "max": z.int().nullable().openapi({"format":"int64"}).optional(),
    "min": z.int().nullable().openapi({"format":"int64"}).optional(),
  }),
  z.object({
    "type": z.enum(["number"]),
    "max": z.number().nullable().openapi({"format":"double"}).optional(),
    "min": z.number().nullable().openapi({"format":"double"}).optional(),
  }),
  z.object({
    "type": z.enum(["boolean"]),
  }),
  z.object({
    "type": z.enum(["date"]),
  }).openapi({"description":"`YYYY-MM-DD`"}),
  z.object({
    "type": z.enum(["datetime"]),
  }).openapi({"description":"RFC 3339"}),
  z.object({
    "values": z.array(z.string()),
    "type": z.enum(["enum"]),
  }),
  z.object({
    "to": z.string(),
    "type": z.enum(["ref"]),
  }).openapi({"description":"The id of a record of the config API `to`."}),
  z.object({
    "type": z.enum(["person"]),
  }).openapi({"description":"The id of a person."}),
  z.object({
    "type": z.enum(["json"]),
  }),
  z.object({
    "items": z.lazy(() => FieldKind),
    "type": z.enum(["array"]),
  }),
]));

const Field = registry.register("Field", z.lazy(() => FieldKind).and(z.object({
  "default": z.unknown().nonoptional().openapi({"description":"A literal, or `$actor` (person), `$now` (datetime), `$today` (date)."}).optional(),
  "description": z.string().nullable().optional(),
  "from": z.string().nullable().openapi({"description":"Renames the column of the stored field with this name instead of adding a new column."}).optional(),
  "required": z.boolean().optional(),
  "title": z.string().nullable().optional(),
})));

const Transition = registry.register("Transition", z.strictObject({
  "allowed": z.record(z.string(), z.array(z.string())).openapi(map({ description: "From value to the values it may move to; a value without an entry is final." })).optional(),
  "initial": z.array(z.string()).openapi({"description":"Values a new record may start with; any value when empty."}).optional(),
}));

const Unique = registry.register("Unique", z.strictObject({
  "name": z.string().openapi({"description":"`^[a-z][a-z0-9_]{0,23}$`"}),
  "fields": z.array(z.string()),
}));

const Rules = registry.register("Rules", z.strictObject({
  "append_only": z.boolean().openapi({"description":"Records are never updated or deleted."}).optional(),
  "immutable": z.array(z.string()).openapi({"description":"Fields that never change once set."}).optional(),
  "no_delete": z.boolean().openapi({"description":"Records are never deleted."}).optional(),
  "transitions": z.record(z.string(), Transition).openapi(map({ description: "Enum fields whose value moves only along `allowed`." })).optional(),
  "unique": z.array(Unique).openapi({"description":"Field sets no two records may share while all their values are set."}).optional(),
}).openapi({"description":"Integrity rules the server checks on every write."}));

// `ApiSpecBodySchema` reads each field's kind through `#[serde(flatten)]`.
// Utoipa writes it as `allOf: [FieldKind, {…}]`. spec.ts does not export its nested members.
// The request-body schema is declared here.
const ApiSpec = documents(ApiSpecBodySchema, registry.register("ApiSpec", z.strictObject({
  "title": z.string(),
  "fields": z.record(z.string(), Field).openapi(map({ description: "Field name (`^[a-z][a-z0-9_]{0,39}$`) to its type." })),
  "description": z.string().optional(),
  "rules": Rules.optional(),
  "search": z.array(z.string()).openapi({"description":"The string, text or enum fields `q` searches; all of them when empty."}).optional(),
  "title_field": z.string().nullable().openapi({"description":"The field shown as a record's title."}).optional(),
}).openapi({"description":"A config API: one record type with typed fields, stored in the table `omz.x_<slug>`."})));

const NewApi = model("NewApi", NewApiSchema, {
  fields: { slug: "`^[a-z][a-z0-9-]{0,29}$`; the records live at `/api/v1/x/<slug>`." },
});

const ApiUpdate = model("ApiUpdate", ApiUpdateSchema, {
  fields: {
    revision: "The revision this update was made from; a newer stored one is a `409 stale_revision`.",
    drop: "Stored fields the spec removes whose columns and data may be deleted.",
  },
});

const ValidateBody = model("ValidateBody", ValidateBodySchema);

const ApiStatus = registry.register("ApiStatus", z.enum(["live", "archived"]) satisfies z.ZodType<ApiStatusType>);

/** `ApiDetail`, inlined by its page. */
const ApiDetailItem = z
  .object({
    slug: z.string(),
    status: ApiStatus,
    revision: z.int().openapi({ format: "int64" }),
    spec: ApiSpec,
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  })
  .describe("A config API as stored: its current spec and revision.");
const ApiDetail = registry.register("ApiDetail", ApiDetailItem);

const Issue = registry.register(
  "Issue",
  z.object({ path: z.string(), reason: z.string() }).describe("One problem in a spec: where and why.") satisfies z.ZodType<IssueType>,
);

const Change = registry.register(
  "Change",
  z
    .union([
      z.object({ op: z.enum(["create_table"]) }),
      z.object({ field: z.string(), column_type: z.string(), op: z.enum(["add_column"]) }),
      z.object({ from: z.string(), to: z.string(), op: z.enum(["rename_column"]) }),
      z.object({ field: z.string(), op: z.enum(["drop_column"]) }),
      z.object({ name: z.string(), fields: z.array(z.string()), op: z.enum(["create_unique"]) }),
      z.object({ name: z.string(), op: z.enum(["drop_unique"]) }),
    ])
    .describe("One step of the schema change a spec save makes to the API's table.") satisfies z.ZodType<ChangeType>,
);

const Validation = registry.register(
  "Validation",
  z
    .object({ ok: z.boolean(), issues: z.array(Issue), changes: z.array(Change) })
    .describe("What saving the spec would do: its problems, or the schema changes.") satisfies z.ZodType<ValidationType>,
);

const Saved = registry.register(
  "Saved",
  z
    .object({ api: ApiDetail, changes: z.array(Change) })
    .describe("The saved API and the schema changes the save made."),
);

/** `Revision`, inlined by its page (`actor_id` is an `Option` utoipa left out of `required`). */
const RevisionItem = z.object({
  revision: z.int().openapi({ format: "int64" }),
  spec: z.unknown().nonoptional(),
  changes: z.unknown().nonoptional(),
  note: z.string(),
  created_at: z.iso.datetime(),
  actor_id: z.uuid().nullable().optional(),
});
registry.register("Revision", RevisionItem);

// Audiences

model("Audience", AudienceSchema, {
  description: "Who something reaches: everyone signed in, listed people (emails), realm roles or groups.",
  fields: {
    people: "Emails, compared ignoring case. An API key matches as its owner.",
    roles: "Realm roles or API key scopes, compared ignoring case.",
    groups: "Group names or full paths such as `/teams/platform`, compared ignoring case.\nAn API key matches as its owner.",
  },
});

// Layout

const Placement = model("Placement", PlacementSchema, {
  description: "Where an added or moved node goes; the end of its list when none is set.",
});

const SetValues = model("SetValues", SetValuesSchema, {
  fields: { props: "Merged into the node's props; a null value deletes that key." },
  maps: ["params"],
  patch: {
    props: z
      .custom<Record<string, unknown> | null>((v) => typeof v === "object")
      .openapi({ type: ["object", "null"] })
      .optional(),
  },
});

const LayoutNode = model("LayoutNode", LayoutNodeSchema, {
  description:
    "One node of the layout tree. Spaces hold `nav`, pages hold `sections`, sections hold `children`.\nThe schema describes those lists as plain objects, so tools that inline `$ref`s never recurse.\nNo-code pages are pages whose sections name a view (`os.table`, `os.form`, `os.detail`) and an API in `props`.",
  fields: {
    id: "`^[a-z0-9][a-z0-9._:/~-]{0,127}$`, unique among its siblings.",
    kind: "A section's kind (`section`, `tab`, `column`, …).",
    page: "Nav entries: the page they open.",
    home: "Spaces: the page they land on.",
    component: "Pages and sections: `os.<name>` or `plugin:<plugin-id>/<expose>`.",
    source: "Pages: `builtin`, `config` or `plugin`.",
    locked: "Resolved layouts only: hidden by a locked overlay, so a person's own overlay cannot show it.",
    nav: "Spaces: their nav entries, each a layout node.",
    sections: "Pages: their sections, each a layout node.",
    children: "Sections: the sections inside them, each a layout node.",
  },
  maps: ["params"],
  patch: { props: object().optional(), nav: nodes(), sections: nodes(), children: nodes() },
});

// `LayoutOpSchema` reads `place` with `#[serde(flatten)]`, which the generator cannot write as utoipa's
// `allOf: [Placement, {…}]`: declared here, and documents `LayoutOpSchema` wherever a request has one.
documents(LayoutOpSchema, registry.register("LayoutOp", z.union([
  z.object({
    "target": z.string(),
    "op": z.enum(["hide"]),
  }),
  z.object({
    "target": z.string(),
    "op": z.enum(["show"]),
  }),
  z.object({
    "target": z.string(),
    "values": SetValues,
    "op": z.enum(["set"]),
  }).openapi({"description":"Sets display fields; `props` merge."}),
  Placement.and(z.object({
    "target": z.string(),
    "parent": z.string().nullable().optional(),
  })).and(z.object({
    "op": z.enum(["move"]),
  }).openapi({"description":"Reorders a node, or moves it to another list of the same kind."})).openapi({"description":"Reorders a node, or moves it to another list of the same kind."}),
  Placement.and(z.object({
    "parent": z.string(),
    "node": LayoutNode,
  })).and(z.object({
    "op": z.enum(["add"]),
  }).openapi({"description":"Inserts a node. An existing sibling with its id is updated instead, and moved when the op places it."})).openapi({"description":"Inserts a node. An existing sibling with its id is updated instead, and moved when the op places it."}),
  z.object({
    "target": z.string(),
    "op": z.enum(["remove"]),
  }).openapi({"description":"Deletes a node an overlay added; hides any other."}),
]).openapi({"description":"One change to a layout. Addresses are `/`-joined `kind:id` segments (`space:ops/nav:tasks`,\n`page:tasks/section:list`); `global`, `space` and `page` name the top-level lists."})));

model("LayoutWarning", LayoutWarningSchema, {
  description: "An op that did not apply: its overlay, its index there, why, and the address it names.",
  fields: {
    code: "`target_missing`, `parent_missing`, `kind_mismatch`, `anchor_missing`, `id_conflict`, `invalid_op` or `locked`.",
  },
});

const Layout = model("Layout", LayoutSchema, {
  description: "A layout: the base, or the base with overlays applied.",
  fields: {
    schema: "`omegastar-layout/1`.",
    base: "What the layout was resolved on: `stored-<revision>`, or `empty` before a base is stored.",
  },
  maps: ["pages"],
});

model("OverlayScope", OverlayScopeSchema);

model("OverlayInput", OverlayInputSchema, {
  description: "One overlay as a resolution input, in resolution order.",
});

const Overlay = model("Overlay", OverlaySchema, {
  description: "An org, audience or person overlay as stored.",
  fields: { locked: "Its hides stick against people's own overlays." },
});

const OverlayPut = model("OverlayPut", OverlayPutSchema, {
  description: "`PUT /api/v1/platform/layout/overlays/{slug}`: an org or audience overlay.",
});

const MyOverlay = model("MyOverlay", MyOverlaySchema, { description: "A person's own overlay." });

// Plugins

model("ExposeKind", ExposeKindSchema);

model("Expose", ExposeSchema);

model("ManifestRemote", ManifestRemoteSchema, {
  fields: { name: "The Module Federation container name.", entry: "The remote entry's path inside the bundle." },
});

model("ContributedSpace", ContributedSpaceSchema, {
  fields: {
    home: "A page id of the same plugin.",
    group:
      "`true` shows the space as its own collapsible group in the sidebar, `false` as a titled list under More.\nAbsent, the spaces of a service module's plugin (`service.<id>`) are groups.",
  },
});

model("ContributedPage", ContributedPageSchema, {
  fields: { component: "The expose that renders it (`./Board`)." },
});

model("ContributedNav", ContributedNavSchema, {
  fields: { space: "The space it goes in.", page: "A page id of the same plugin." },
});

model("Contributes", ContributesSchema, {
  description: "The spaces, pages and nav entries a plugin adds to the layout of the people it reaches.",
});

model("Manifest", ManifestSchema, {
  description: "What a plugin says about itself (its manifest); every key is optional.",
  fields: {
    exposes: "Expose name (`./Board`) to what it is.",
    requires:
      "Permissions the plugin needs, such as `x.tasks:read`.\nPeople without every one of them do not get it in their layout, so they never open a page that can only fail.",
  },
  maps: ["exposes"],
});

model("PluginRemote", PluginRemoteSchema, {
  description: "How a client loads a plugin: its container name and remote entry URL.",
});

model("PluginStatus", PluginStatusSchema);

model("PluginInput", PluginInputSchema, {
  description: "One plugin in a person's layout inputs.",
  maps: ["exposes"],
  patch: { settings: object() },
});

const LayoutInputs = model("LayoutInputs", LayoutInputsSchema, {
  description:
    "The layout inputs of one person: the base version, their overlays in order and the plugins that reach them.",
  fields: { revision: "Changes whenever any input changes." },
});

model("SourceKind", SourceKindSchema);

model("VersionSource", VersionSourceSchema);

model("PluginVersion", PluginVersionSchema);

const PluginSummary = model("PluginSummary", PluginSummarySchema, {
  description: "A registered plugin as admins manage it.",
});

const PluginPut = model("PluginPut", PluginPutSchema, {
  description: "`PUT /api/v1/platform/plugins/{id}`: registers a plugin or renames it.",
});

const PluginPatch = model("PluginPatch", PluginPatchSchema, {
  description:
    "`PATCH /api/v1/platform/plugins/{id}`: turn it on or off, choose who it reaches and which version runs.",
});

const RemoteVersion = model("RemoteVersion", RemoteVersionSchema, {
  description: "`POST /api/v1/platform/plugins/{id}/versions` with JSON: a remote entry served elsewhere.",
  fields: {
    url: "The `https` URL of the remote entry (`…/remoteEntry.js`).",
    manifest: "The plugin's manifest; when absent the server reads `omegastar-plugin.json` next to the entry.",
  },
});

const BundleUpload = model("BundleUpload", BundleUploadSchema, {
  description: "`POST /api/v1/platform/plugins/{id}/versions` as `multipart/form-data`: a built bundle.",
  fields: { bundle: "A `.zip` or `.tar.gz` of the built plugin." },
  patch: { bundle: z.string().openapi({ format: "binary" }) },
});

const PluginIngest = model("PluginIngest", PluginIngestSchema, {
  description: "A new version: its name, digest, and what the server noticed about it.",
});

// Settings

const SettingValue = model("SettingValue", SettingValueSchema);

/** `Setting`, inlined by its page. */
const SettingItem = z
  .object({
    key: z.string(),
    description: z.string(),
    schema: z.unknown().nonoptional().describe("JSON Schema of the value."),
    value: z.unknown().nonoptional(),
    default: z.unknown().nonoptional(),
  })
  .describe("A platform setting: its value, default and the schema values must fit.") satisfies z.ZodType<SettingType>;
const Setting = registry.register("Setting", SettingItem);

// Pages

const Paged_ApiDetail = paged("ApiDetail", ApiDetailItem);
const Paged_Overlay = paged("Overlay", inline(OverlaySchema));
const Paged_PluginSummary = paged("PluginSummary", inline(PluginSummarySchema));
const Paged_Revision = paged("Revision", RevisionItem);
const Paged_Setting = paged("Setting", SettingItem);

// Operations

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/apis",
  tags: ["platform"],
  summary: "List config APIs, archived ones included",
  operationId: "platform.apis.list",
  request: {
    // `Query<ListQuery>`: core parses it by hand (`ListQuery.fromQuery`), without a zod schema.
    query: z.object({
      "limit": z.int().min(0).openapi({"format":"int32"}).optional(),
      "cursor": z.string().optional(),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Paged_ApiDetail } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/platform/apis",
  tags: ["platform"],
  summary: "Create a config API and its table",
  operationId: "platform.apis.create",
  request: {
    body: {
      content: {
        "application/json": { schema: NewApi },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "", content: { "application/json": { schema: Saved } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/platform/apis/_validate",
  tags: ["platform"],
  summary: "Check a spec and show the table changes saving it would make, without saving",
  operationId: "platform.apis.validate",
  request: {
    body: {
      content: {
        "application/json": { schema: ValidateBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Validation } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/apis/{slug}",
  tags: ["platform"],
  summary: "Get a config API's spec",
  operationId: "platform.apis.get",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: ApiDetail } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/platform/apis/{slug}",
  tags: ["platform"],
  summary: "Save a new revision of a config API's spec and migrate its table (restores an archived API)",
  operationId: "platform.apis.update",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
    body: {
      content: {
        "application/json": { schema: ApiUpdate },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Saved } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/platform/apis/{slug}",
  tags: ["platform"],
  summary: "Archive a config API (keeps its records), or purge it with ?mode=purge (admin; drops its table)",
  operationId: "platform.apis.delete",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
    // `Query<DeleteQuery>` has a utoipa `$ref` to `DeleteMode`, which is absent from components.
    // `manage.ts` keeps `DeleteQuerySchema` private.
    query: z.object({
      "mode": z.any().openapi({ $ref: "#/components/schemas/DeleteMode" } as ZodOpenAPIMetadata).optional().openapi({ param: {"description":"archive (default) or purge"} }),
    }),
  },
  responses: {
    "204": { description: "Archived or purged" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/apis/{slug}/openapi.json",
  tags: ["platform"],
  summary: "The OpenAPI document of a config API's routes",
  operationId: "platform.apis.openapi",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
  },
  responses: {
    "200": { description: "OpenAPI 3.1 document", content: { "application/json": {} } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/apis/{slug}/revisions",
  tags: ["platform"],
  summary: "List the saved revisions of a config API, newest first",
  operationId: "platform.apis.revisions",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
    // `Query<ListQuery>`: core parses it by hand (`ListQuery.fromQuery`), without a zod schema.
    query: z.object({
      "limit": z.int().min(0).openapi({"format":"int32"}).optional(),
      "cursor": z.string().optional(),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Paged_Revision } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/apis/{slug}/types.ts",
  tags: ["platform"],
  summary: "TypeScript types of a config API's records and bodies",
  operationId: "platform.apis.types",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
  },
  responses: {
    "200": { description: "TypeScript source", content: { "text/plain": {} } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/layout",
  tags: ["platform"],
  summary: "The caller's layout inputs: base version, overlays in order and plugins",
  operationId: "platform.layout.inputs",
  responses: {
    "200": { description: "", content: { "application/json": { schema: LayoutInputs } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/layout/base",
  tags: ["platform"],
  summary: "The stored base layout every overlay applies to",
  operationId: "platform.layout.base",
  responses: {
    "200": { description: "", content: { "application/json": { schema: Layout } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/platform/layout/base",
  tags: ["platform"],
  summary: "Replace the base layout (admin)",
  operationId: "platform.layout.base_set",
  request: {
    body: {
      content: {
        "application/json": { schema: Layout },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Layout } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/layout/me",
  tags: ["platform"],
  summary: "The caller's own layout overlay",
  operationId: "platform.layout.mine",
  responses: {
    "200": { description: "", content: { "application/json": { schema: MyOverlay } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/platform/layout/me",
  tags: ["platform"],
  summary: "Replace the caller's own layout overlay",
  operationId: "platform.layout.mine_set",
  request: {
    body: {
      content: {
        "application/json": { schema: MyOverlay },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: MyOverlay } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/layout/overlays",
  tags: ["platform"],
  summary: "List the org and audience overlays",
  operationId: "platform.layout.overlays",
  responses: {
    "200": { description: "", content: { "application/json": { schema: Paged_Overlay } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/layout/overlays/{slug}",
  tags: ["platform"],
  summary: "Get an org or audience overlay",
  operationId: "platform.layout.overlay",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Overlay } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/platform/layout/overlays/{slug}",
  tags: ["platform"],
  summary: "Create or replace an org or audience overlay (admin)",
  operationId: "platform.layout.overlay_put",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
    body: {
      content: {
        "application/json": { schema: OverlayPut },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Overlay } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/platform/layout/overlays/{slug}",
  tags: ["platform"],
  summary: "Delete an org or audience overlay (admin)",
  operationId: "platform.layout.overlay_delete",
  request: {
    params: z.object({
      "slug": z.string(),
    }),
  },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/layout/resolved",
  tags: ["platform"],
  summary: "The caller's layout with every overlay and plugin applied",
  operationId: "platform.layout.resolved",
  responses: {
    "200": { description: "", content: { "application/json": { schema: Layout } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/plugins",
  tags: ["platform"],
  summary: "List plugins: all of them for admins, the enabled ones that reach the caller for others",
  operationId: "platform.plugins.list",
  responses: {
    "200": { description: "", content: { "application/json": { schema: Paged_PluginSummary } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/plugins/{id}",
  tags: ["platform"],
  summary: "Get one plugin with its versions",
  operationId: "platform.plugins.get",
  request: {
    params: z.object({
      "id": z.string(),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: PluginSummary } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/platform/plugins/{id}",
  tags: ["platform"],
  summary: "Register a plugin, or rename it (admin)",
  operationId: "platform.plugins.put",
  request: {
    params: z.object({
      "id": z.string(),
    }),
    body: {
      content: {
        "application/json": { schema: PluginPut },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: PluginSummary } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/platform/plugins/{id}",
  tags: ["platform"],
  summary: "Delete a plugin and every version of it (admin)",
  operationId: "platform.plugins.delete",
  request: {
    params: z.object({
      "id": z.string(),
    }),
  },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/platform/plugins/{id}",
  tags: ["platform"],
  summary: "Enable or disable a plugin, set its audience or its current version (admin)",
  operationId: "platform.plugins.update",
  request: {
    params: z.object({
      "id": z.string(),
    }),
    body: {
      content: {
        "application/json": { schema: PluginPatch },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: PluginSummary } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/platform/plugins/{id}/versions",
  tags: ["platform"],
  summary: "Add a version: a remote entry URL (JSON) or a built .zip / .tar.gz bundle (multipart field bundle, or the raw body); it becomes current (admin)",
  operationId: "platform.plugins.version_add",
  request: {
    params: z.object({
      "id": z.string(),
    }),
    body: {
      content: {
        "application/json": { schema: RemoteVersion },
        "multipart/form-data": { schema: BundleUpload },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "", content: { "application/json": { schema: PluginIngest } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/platform/plugins/{id}/versions/{version}",
  tags: ["platform"],
  summary: "Delete one version of a plugin; the current version cannot be deleted (admin)",
  description: "Deletes the version and its stored files. `409 version_current` for the version the plugin runs now: make another one current first, or delete the whole plugin.",
  operationId: "platform.plugins.version_delete",
  request: {
    params: z.object({
      "id": z.string(),
      "version": z.string(),
    }),
  },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/settings",
  tags: ["platform"],
  summary: "List the platform settings with their values and schemas",
  operationId: "platform.settings.list",
  responses: {
    "200": { description: "", content: { "application/json": { schema: Paged_Setting } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/platform/settings/{key}",
  tags: ["platform"],
  summary: "Get one platform setting",
  operationId: "platform.settings.get",
  request: {
    params: z.object({
      "key": z.string(),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Setting } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/platform/settings/{key}",
  tags: ["platform"],
  summary: "Set a platform setting (admin)",
  operationId: "platform.settings.set",
  request: {
    params: z.object({
      "key": z.string(),
    }),
    body: {
      content: {
        "application/json": { schema: SettingValue },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Setting } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/platform/settings/{key}",
  tags: ["platform"],
  summary: "Reset a platform setting to its default (admin)",
  operationId: "platform.settings.reset",
  request: {
    params: z.object({
      "key": z.string(),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: Setting } } },
  },
});

/// The static fragment comes from the Rust module's utoipa document. Its version is the running release.
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-platform",
    description: "Omegastar Zero Platform module",
    tags: [{ name: "platform", description: "Config APIs, layout, plugins and settings" }],
  });
}
