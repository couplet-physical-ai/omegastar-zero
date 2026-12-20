//! The module's own OpenAPI fragment (utoipa's document of the `services.*` admin API),
//! declared with zod. Not to be confused with `./openapi.ts`, which reads the documents installed services serve.
//!
//! The request bodies and queries are the schemas the handlers validate with (http.ts, backup.ts, manifest.ts).
//! Where utoipa wrote something the validating schema does not carry (doc comments, no `default` for a serde
//! field default, a described `$ref`), the document registers a copy made with `.extend()`/`.describe()`, so
//! validation stays as it is. The answers, TypeScript interfaces in the module, get zod schemas for the document
//! only, checked against those interfaces with `satisfies`.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import type { Backup as BackupAnswer, BackupList as BackupListAnswer, Restored as RestoredAnswer } from "./backup.ts";
import { LIST_QUERY, RESTORE_BODY } from "./backup.ts";
import type { CatalogEntry as CatalogEntryAnswer } from "./catalog.ts";
import type {
  Catalog as CatalogAnswer,
  Logs as LogsAnswer,
  ServiceList as ServiceListAnswer,
  ServiceView as ServiceViewAnswer,
} from "./http.ts";
import { INSTALL_BODY, LOG_QUERY, REMOVE_QUERY, SECRET_VALUE, SET_STATE } from "./http.ts";
import type { Manifest as ManifestValue } from "./manifest.ts";
import { ApiSchema, DatabaseDriverSchema, EventsSchema, ManifestSchema, RuntimeSchema, UiSchema } from "./manifest.ts";
import type { Source as SourceValue, Status as StatusValue } from "./store.ts";

const registry = new OpenApiRegistry();

/** `T` with the keys `K` optional: utoipa left an `Option` field out of `required`, the answer always has it. */
type Documented<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

/** A `ServiceView` as documented: utoipa left its `Option` fields out of `required`. */
type ServiceViewDoc = Documented<ServiceViewAnswer, "db_role" | "plugin" | "schema">;

/** `next_cursor` of a one-page list: `Option<String>`, out of `required`. */
const nextCursor = z.string().nullable().optional();

/** The `propertyNames` utoipa wrote for a `HashMap<String, _>`. */
const STRING_KEYS = { propertyNames: { type: "string" } } as const;

// Request schemas: manifest.ts's, with the doc comments of the Rust types.

const Api = registry.register(
  "Api",
  ApiSchema.extend({
    openapi: ApiSchema.shape.openapi.describe("Path of the service's `OpenAPI` document."),
    prefix: ApiSchema.shape.prefix.describe("Always `/api/v1/<id>`; may be left out."),
  }),
);

const DatabaseDriver = registry.register(
  "DatabaseDriver",
  DatabaseDriverSchema.describe(
    "How a service's PostgreSQL driver reads `sslmode`, which decides how its `DATABASE_URL` asks for TLS.",
  ),
);

const Events = registry.register(
  "Events",
  EventsSchema.extend({
    webhook: EventsSchema.shape.webhook.describe("Path the server posts events to."),
    types: z.array(z.string()).optional().describe("Event types to receive; all of them when empty."),
  }),
);

const Runtime = registry.register(
  "Runtime",
  RuntimeSchema.extend({
    binary: RuntimeSchema.shape.binary.describe(
      "An `https://` URL, or an absolute path (or `file://` URL) on the server.",
    ),
    health: z.string().optional().describe("Path that answers 2xx once the service is up."),
    port: RuntimeSchema.shape.port.describe(
      "The port the server gives the service when it is free; any free port otherwise. Passed as `PORT`.",
    ),
    sha256: RuntimeSchema.shape.sha256.describe("SHA-256 (hex) the downloaded binary must have."),
  }).describe("How the service runs: an OCI image on K3s, or a single binary under systemd."),
);

const Ui = registry.register(
  "Ui",
  UiSchema.extend({
    plugin: UiSchema.shape.plugin.describe(
      "The Module Federation remote entry, under `/ui/`, with `omegastar-plugin.json` next to it.",
    ),
  }),
);

const Manifest = registry.register(
  "Manifest",
  ManifestSchema.extend({
    $schema: ManifestSchema.shape.$schema.describe("JSON Schema reference for editors; ignored."),
    id: ManifestSchema.shape.id.describe(
      "Module id: the permission prefix, the API prefix `/api/v1/<id>` and the database schema name.",
    ),
    description: z.string().optional(),
    runtime: Runtime,
    api: Api.optional(),
    public_paths: z
      .array(z.string())
      .optional()
      .describe("Paths anyone may call without signing in: exact, or a prefix ending in `/*`."),
    ui: Ui.nullish(),
    permissions: z
      .record(z.string(), z.string())
      .openapi({
        description: "Permissions beyond `<id>:read`, `<id>:write` and `<id>:admin`, with what each allows.",
        ...STRING_KEYS,
      })
      .optional(),
    roles: z
      .record(z.string(), z.array(z.string()))
      .openapi({
        description: "Permissions added to the built-in `member` and `guest` roles.",
        ...STRING_KEYS,
      })
      .optional(),
    database: z
      .boolean()
      .optional()
      .describe("Whether the service gets a schema of its own in the server's database."),
    database_driver: DatabaseDriver.optional().openapi({
      description:
        "The driver family the service reads `DATABASE_URL` with, which decides how the URL asks for TLS.",
    }),
    secrets: z
      .array(z.string())
      .optional()
      .describe("Environment variables the server generates once and keeps, such as encryption keys."),
    connections: z
      .array(z.string())
      .optional()
      .describe("Connections the service uses through the Connections module."),
    events: Events.nullish(),
  }).describe("A service module's manifest."),
);

// Request schemas: the bodies of http.ts and backup.ts.

const InstallBody = registry.register(
  "InstallBody",
  INSTALL_BODY.extend({
    manifest: Manifest.describe("The manifest itself.").nullish(),
    source: INSTALL_BODY.shape.source.describe(
      "An `http(s)` URL of a manifest, or an image reference with `/omz-module.json` inside.",
    ),
  }).describe("`services.install` and `services.update`: a manifest, or where to read one."),
);

const SetState = registry.register("SetState", SET_STATE);

const SecretValue = registry.register("SecretValue", SECRET_VALUE.describe("A new value for a declared secret."));

const RestoreBody = registry.register(
  "RestoreBody",
  RESTORE_BODY.extend({
    file: RESTORE_BODY.shape.file.describe("A file name `services.backup` answered."),
  }).describe("Which backup to restore."),
);

// Answers.

const Backup = registry.register(
  "Backup",
  z
    .object({
      id: z.string().describe("Module id."),
      file: z.string().describe("The file name under `<data_dir>/backups/<id>/`, which `services.restore` takes."),
      bytes: z.int().min(0).openapi({ format: "int64" }),
      created_at: z.iso.datetime(),
    })
    .describe("A backup file of a module.") satisfies z.ZodType<BackupAnswer>,
);

const BackupList = registry.register(
  "BackupList",
  z
    .object({ items: z.array(Backup), next_cursor: nextCursor })
    .describe("Every kept backup, newest first; there is only ever one page.") satisfies z.ZodType<
    Documented<BackupListAnswer, "next_cursor">
  >,
);

const CatalogEntry = registry.register(
  "CatalogEntry",
  z
    .object({
      id: z.string().describe("The module id; install it with this as `source`."),
      name: z.string(),
      summary: z.string(),
      image: z.string(),
      license: z.string(),
      source: z.string().describe("The project the image is built from."),
      revision: z.string().describe("The commit of `source` the image is built from."),
      installed: z.boolean(),
    })
    .describe("An add-on as `services.catalog` lists it.") satisfies z.ZodType<CatalogEntryAnswer>,
);

const Catalog = registry.register(
  "Catalog",
  z
    .object({ items: z.array(CatalogEntry), next_cursor: nextCursor })
    .describe("The add-on catalog; there is only ever one page.") satisfies z.ZodType<
    Documented<CatalogAnswer, "next_cursor">
  >,
);

const Logs = registry.register(
  "Logs",
  z.object({ text: z.string() }).describe("The output of a service.") satisfies z.ZodType<LogsAnswer>,
);

const Restored = registry.register(
  "Restored",
  z
    .object({ id: z.string(), file: z.string(), finished_at: z.iso.datetime() })
    .describe("What a restore put back.") satisfies z.ZodType<RestoredAnswer>,
);

/** `Source` as utoipa wrote serde's adjacent tagging (`kind`, `value`): one object per variant. */
const Source = registry.register(
  "Source",
  z
    .union([
      z.object({ kind: z.enum(["inline"]) }).describe("Sent in the request body."),
      z
        .object({ value: z.string().describe("Fetched from an `http(s)` URL."), kind: z.enum(["url"]) })
        .describe("Fetched from an `http(s)` URL."),
      z
        .object({
          value: z.string().describe("Read from `/omz-module.json` inside an image."),
          kind: z.enum(["image"]),
        })
        .describe("Read from `/omz-module.json` inside an image."),
    ])
    .describe("Where a manifest came from, so `update` can read it again.") satisfies z.ZodType<SourceValue>,
);

const Status = registry.register(
  "Status",
  z
    .enum(["installing", "running", "unhealthy", "stopped", "failed"])
    .describe("What the service is doing.") satisfies z.ZodType<StatusValue>,
);

const ServiceView = registry.register(
  "ServiceView",
  z
    .object({
      id: z.string(),
      name: z.string(),
      version: z.string(),
      description: z.string(),
      enabled: z.boolean(),
      status: Status,
      detail: z.string().describe("What the last install, update or health check noticed."),
      runtime: z.string().describe("`k3s` or `systemd`."),
      port: z.int().min(0).openapi({ format: "int32" }),
      api_prefix: z.string(),
      permissions: z.array(z.string()),
      operations: z.array(z.string()).describe("Ids of the operations merged into the server's API description."),
      source: Source,
      // The manifest as stored, written as an opaque object (utoipa's `Object` for it).
      manifest: z.custom<ManifestValue>((v) => typeof v === "object" && v !== null).openapi({ type: "object" }),
      installed_at: z.iso.datetime(),
      updated_at: z.iso.datetime(),
      db_role: z
        .string()
        .nullable()
        .optional()
        .describe("The module's own database role; `null` when it shares the server's."),
      plugin: z.string().nullable().optional().describe("The plugin id of the module's UI, when it has one."),
      schema: z
        .string()
        .nullable()
        .optional()
        .describe("The module's schema in the server's database, when it has one."),
    })
    .describe("A service module as admins see it.") satisfies z.ZodType<ServiceViewDoc>,
);

const ServiceList = registry.register(
  "ServiceList",
  z
    .object({ items: z.array(ServiceView), next_cursor: nextCursor })
    .describe("A page of service modules; there is only ever one.") satisfies z.ZodType<
    Documented<Omit<ServiceListAnswer, "items"> & { items: ServiceViewDoc[] }, "next_cursor">
  >,
);

// Operations, in the golden's order.

const moduleId = z.string().openapi({ param: { description: "Module id" } });
const secretName = z.string().openapi({ param: { description: "Secret name" } });
const json = <S extends z.ZodType>(schema: S) => ({ content: { "application/json": { schema } } });
const body = <S extends z.ZodType>(schema: S) => ({ ...json(schema), required: true });

registry.registerPath({
  method: "get",
  path: "/api/v1/services",
  tags: ["services"],
  summary: "List installed service modules with their status",
  operationId: "services.list",
  responses: { "200": { description: "", ...json(ServiceList) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/services",
  tags: ["services"],
  summary: "Install a service module from its manifest, a manifest URL or an image (admin)",
  operationId: "services.install",
  request: { body: body(InstallBody) },
  responses: { "201": { description: "", ...json(ServiceView) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/services/backups",
  tags: ["services"],
  summary: "List the backups kept on the server, newest first, for every module or one (admin)",
  operationId: "services.backups_list",
  request: {
    query: LIST_QUERY.extend({ module: LIST_QUERY.shape.module.describe("Only this module's backups.") }),
  },
  responses: { "200": { description: "", ...json(BackupList) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/services/catalog",
  tags: ["services"],
  summary: "List the add-on modules this server offers and whether each is installed",
  description: 'Install one with services.install and its id as source, e.g. {"source": "procure"}.',
  operationId: "services.catalog",
  responses: { "200": { description: "", ...json(Catalog) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/services/{id}",
  tags: ["services"],
  summary: "Get one service module",
  operationId: "services.get",
  request: { params: z.object({ id: moduleId }) },
  responses: { "200": { description: "", ...json(ServiceView) } },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/services/{id}",
  tags: ["services"],
  summary: "Update a service module: a new manifest, or its source read again, then a redeploy (admin)",
  operationId: "services.update",
  request: { params: z.object({ id: moduleId }), body: body(InstallBody) },
  responses: { "200": { description: "", ...json(ServiceView) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/services/{id}",
  tags: ["services"],
  summary: "Remove a service module; with purge=true also drop its schema, database role and secrets (admin)",
  operationId: "services.remove",
  request: {
    params: z.object({ id: moduleId }),
    query: REMOVE_QUERY.extend({ purge: REMOVE_QUERY.shape.purge.describe("Also delete the module's data") }),
  },
  responses: { "204": { description: "Removed" } },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/services/{id}",
  tags: ["services"],
  summary: "Turn a service module on or off, as Settings, Modules does (admin)",
  operationId: "services.set_enabled",
  request: { params: z.object({ id: moduleId }), body: body(SetState) },
  responses: { "200": { description: "", ...json(ServiceView) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/services/{id}/backups",
  tags: ["services"],
  summary:
    "Back up a module's data: an installed service module's schema or a built-in engine's database (admin)",
  description:
    "Writes a pg_dump archive under the server's data directory and answers its file name, which services.restore takes. An engine that keeps its data outside PostgreSQL (the ERP) writes its own archive there instead. The module keeps running.",
  operationId: "services.backup",
  request: { params: z.object({ id: moduleId }) },
  responses: { "201": { description: "", ...json(Backup) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/services/{id}/backups/{file}",
  tags: ["services"],
  summary: "Delete a backup services.backup made (admin)",
  operationId: "services.backup_delete",
  request: {
    params: z.object({
      id: moduleId,
      file: z.string().openapi({ param: { description: "The file name services.backup answered" } }),
    }),
  },
  responses: {
    "204": { description: "Deleted" },
    "400": { description: "invalid_backup: not the name of a backup of the module" },
    "404": { description: "No such backup" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/services/{id}/logs",
  tags: ["services"],
  summary: "Read the last lines a service module or a built-in engine wrote (admin)",
  operationId: "services.logs",
  request: {
    params: z.object({ id: moduleId }),
    query: LOG_QUERY.extend({
      lines: LOG_QUERY.shape.lines.describe("How many lines, 200 by default and 2000 at most"),
    }),
  },
  responses: { "200": { description: "", ...json(Logs) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/services/{id}/restore",
  tags: ["services"],
  summary: "Replace a module's data with a backup services.backup made (admin)",
  description:
    "Stops the module, restores the archive over its schema or database, and starts it again; an engine that wrote its own archive restores it itself. Data written after the backup is lost.",
  operationId: "services.restore",
  "x-omz-destructive": true,
  request: { params: z.object({ id: moduleId }), body: body(RestoreBody) },
  responses: { "200": { description: "", ...json(Restored) } },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/services/{id}/secrets/{name}",
  tags: ["services"],
  summary: "Set one of a service module's declared secrets and restart it with the value (admin)",
  operationId: "services.secret_set",
  request: { params: z.object({ id: moduleId, name: secretName }), body: body(SecretValue) },
  responses: { "200": { description: "", ...json(ServiceView) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/services/{id}/secrets/{name}",
  tags: ["services"],
  summary:
    "Forget the value set for one of a service module's declared secrets; it restarts with a newly generated one (admin)",
  operationId: "services.secret_unset",
  request: { params: z.object({ id: moduleId, name: secretName }) },
  responses: {
    "200": { description: "", ...json(ServiceView) },
    "400": { description: "unknown_secret: the manifest declares no such secret" },
  },
});

/** The module's own operations (the `services.*` admin API), with the running release as its version. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-services",
    description: "Omegastar Zero service modules: run, proxy and register modules written in any language",
    tags: [
      {
        name: "services",
        description: "Service modules: install, update, switch and remove modules that run next to the server",
      },
    ],
  });
}
