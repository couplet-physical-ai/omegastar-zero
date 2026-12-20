//! Test helpers compare each module's `spec().openapi()` serialization with its v0.2.5 golden.
//! Each `testdata/openapi/<id>.json` golden uses utoipa's pretty output and writes `<version>` in place of the version.

import { expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import type { ModuleSpec } from "./module.ts";
import { type OpenApi, serializeOpenApi } from "./openapi.ts";
import { VERSION } from "./version.ts";

/** Where the v0.2.5 fragment of every built-in module is, by module id. */
export const GOLDEN_FRAGMENTS = new URL("testdata/openapi/", import.meta.url);

/** The bytes the server serves for `doc`, with the server's version written `<version>` as the goldens have it. */
export function fragmentBytes(doc: OpenApi): string {
  const version = doc.info?.version === VERSION ? "<version>" : doc.info?.version;
  return serializeOpenApi({ ...doc, info: { ...doc.info, version: version ?? "" } });
}

/** What a module's fragment has added since v0.2.5: whole paths, whole component schemas, and properties of schemas. */
export interface Additions {
  paths?: string[];
  /** Component schemas that are new as a whole. */
  schemas?: string[];
  /** Tags that are new as a whole (a module new since v0.2.5 brings its own). */
  tags?: string[];
  /**
   * Property names by schema name; each is dropped from the schema's `required` too. A schema that holds another one
   * inline names the inner object as `<schema>/<JSON pointer inside it>`, such as `Items_KeyView/properties/items/items`.
   */
  properties?: Record<string, string[]>;
  /** Parameter names by operation, written `<METHOD> <path>`. */
  parameters?: Record<string, string[]>;
  /** Response status codes by operation, written `<METHOD> <path>`. */
  responses?: Record<string, string[]>;
}

/** Modules that are new since v0.2.5, so they have no golden fragment; ADDED_SINCE_V025 names all of their document. */
export const MODULES_ADDED_SINCE_V025: readonly string[] = ["expenses", "drive", "crm", "audit"];

/**
 * The modules the release ships: v0.2.5's, which have a golden fragment, and those named in MODULES_ADDED_SINCE_V025.
 * A module added in a checkout, as `create-module --kind server` makes one, is none of them.
 * The parity tests leave it out and name it on stderr, so a new module does not turn them red.
 */
export function releaseModules(): ReadonlySet<string> {
  const index = JSON.parse(readFileSync(new URL("index.json", GOLDEN_FRAGMENTS), "utf8")) as { id: string }[];
  return new Set([...index.map((module) => module.id), ...MODULES_ADDED_SINCE_V025]);
}

/** The specs of `specs` that the release ships ([`releaseModules`]); notes the others on stderr once. */
export function releaseSpecs(specs: readonly ModuleSpec[]): ModuleSpec[] {
  const release = releaseModules();
  const local = specs.filter((spec) => !release.has(spec.id)).map((spec) => spec.id);
  if (local.length > 0) process.stderr.write(`not judged against v0.2.5, added in this checkout: ${local.join(", ")}\n`);
  return specs.filter((spec) => release.has(spec.id));
}

/** What each module has added since v0.2.5, by module id. Everything else stays v0.2.5's byte for byte. */
export const ADDED_SINCE_V025: Record<string, Additions> = {
  // 0.3.0: the Expenses module, new as a whole.
  expenses: {
    paths: [
      "/api/v1/expenses",
      "/api/v1/expenses/export",
      "/api/v1/expenses/export.csv",
      "/api/v1/expenses/import",
      "/api/v1/expenses/import/template",
      "/api/v1/expenses/policy",
      "/api/v1/expenses/read",
      "/api/v1/expenses/reading",
      "/api/v1/expenses/reading/models",
      "/api/v1/expenses/reading/test",
      "/api/v1/expenses/{id}",
      "/api/v1/expenses/{id}/receipts",
      "/api/v1/expenses/{id}/receipts/{receipt}",
      "/api/v1/expenses/{id}/receipts/{receipt}/read",
      "/api/v1/expenses/{id}/reimburse",
      "/api/v1/expenses/{id}/unreimburse",
    ],
    schemas: [
      "Expense",
      "ExpenseImportResult",
      "ExpensePage",
      "ExpensePolicy",
      "ReadingSettings",
      "ReadingSettingsInput",
      "Receipt",
    ],
    tags: ["expenses"],
  },
  // 0.3.0: the Drive module, new as a whole.
  drive: {
    paths: [
      "/api/v1/drive/admin/disable",
      "/api/v1/drive/admin/enable",
      "/api/v1/drive/admin/install",
      "/api/v1/drive/admin/purge",
      "/api/v1/drive/admin/quota/{person}",
      "/api/v1/drive/admin/reconfigure",
      "/api/v1/drive/admin/remove",
      "/api/v1/drive/admin/secrets/rotate",
      "/api/v1/drive/admin/settings",
      "/api/v1/drive/admin/status",
      "/api/v1/drive/admin/sync",
      "/api/v1/drive/app-tokens",
      "/api/v1/drive/app-tokens/{token}",
      "/api/v1/drive/dl/{token}",
      "/api/v1/drive/drives",
      "/api/v1/drive/drives/{drive}",
      "/api/v1/drive/drives/{drive}/members",
      "/api/v1/drive/drives/{drive}/members/{member}",
      "/api/v1/drive/drives/{drive}/trash",
      "/api/v1/drive/drives/{drive}/trash/{entry}",
      "/api/v1/drive/drives/{drive}/trash/{entry}/restore",
      "/api/v1/drive/events",
      "/api/v1/drive/files",
      "/api/v1/drive/folders",
      "/api/v1/drive/handovers",
      "/api/v1/drive/handovers/{handover}",
      "/api/v1/drive/handovers/{handover}/assign",
      "/api/v1/drive/items",
      "/api/v1/drive/items/{id}",
      "/api/v1/drive/items/{id}/comments",
      "/api/v1/drive/items/{id}/comments/{comment}",
      "/api/v1/drive/items/{id}/content",
      "/api/v1/drive/items/{id}/copy",
      "/api/v1/drive/items/{id}/link",
      "/api/v1/drive/items/{id}/links",
      "/api/v1/drive/items/{id}/links/{link}",
      "/api/v1/drive/items/{id}/live/base",
      "/api/v1/drive/items/{id}/live/save",
      "/api/v1/drive/items/{id}/preview",
      "/api/v1/drive/items/{id}/shares",
      "/api/v1/drive/items/{id}/shares/{share}",
      "/api/v1/drive/items/{id}/text",
      "/api/v1/drive/items/{id}/versions",
      "/api/v1/drive/items/{id}/versions/{version}/content",
      "/api/v1/drive/items/{id}/versions/{version}/restore",
      "/api/v1/drive/public/{token}",
      "/api/v1/drive/public/{token}/content",
      "/api/v1/drive/public/{token}/files",
      "/api/v1/drive/quota",
      "/api/v1/drive/search",
      "/api/v1/drive/shared",
      "/api/v1/drive/sync",
      "/api/v1/drive/uploads",
      "/api/v1/drive/uploads/{upload}",
    ],
    schemas: [
      "DriveAppToken",
      "DriveAppTokenPage",
      "DriveChange",
      "DriveChunkForm",
      "DriveComment",
      "DriveCommentPage",
      "DriveCopyItem",
      "DriveCrumb",
      "DriveDownloadLink",
      "DriveDrivePatch",
      "DriveFileForm",
      "DriveFolderPage",
      "DriveHandover",
      "DriveHandoverAssign",
      "DriveHandoverPage",
      "DriveInstallBody",
      "DriveItem",
      "DriveItemPatch",
      "DriveLink",
      "DriveLinkPage",
      "DriveLinkPatch",
      "DriveLiveSave",
      "DriveMember",
      "DriveMemberPage",
      "DriveMemberPatch",
      "DriveNewAppToken",
      "DriveNewComment",
      "DriveNewDownloadLink",
      "DriveNewDrive",
      "DriveNewFolder",
      "DriveNewLink",
      "DriveNewMember",
      "DriveNewShare",
      "DriveNewUpload",
      "DrivePrincipal",
      "DrivePublicFileForm",
      "DrivePublicItem",
      "DrivePublicLink",
      "DrivePublicUploaded",
      "DrivePurgeBody",
      "DriveQuota",
      "DriveQuotaBody",
      "DriveReplaceForm",
      "DriveRestoreTrash",
      "DriveSearchHit",
      "DriveSearchPage",
      "DriveSettings",
      "DriveSettingsPatch",
      "DriveShare",
      "DriveSharePage",
      "DriveSharePatch",
      "DriveSharedItem",
      "DriveSharedItemPage",
      "DriveSpace",
      "DriveSpacePage",
      "DriveStatus",
      "DriveSyncInfo",
      "DriveTextFile",
      "DriveTrashEntry",
      "DriveTrashPage",
      "DriveUpload",
      "DriveUploadPage",
      "DriveVersion",
      "DriveVersionPage",
    ],
    tags: ["drive"],
  },
  // 0.3.0: the Google-only sign-in lock.
  // 0.3.0: listed API keys say whether they follow their owner, what they cannot reach and which one asks.
  // Items_KeyView holds a copy of KeyView inline, so its fields are named there too.
  access: {
    paths: ["/api/v1/access/google-lock", "/api/v1/access/google-lock/test"],
    schemas: ["GoogleLock", "GoogleLockSet"],
    properties: {
      KeyView: ["follows_owner", "cannot_reach", "current"],
      "Items_KeyView/properties/items/items": ["follows_owner", "cannot_reach", "current"],
    },
  },
  // 0.3.0: the CRM module, new as a whole.
  crm: {
    paths: [
      "/api/v1/crm/admin/install",
      "/api/v1/crm/admin/purge",
      "/api/v1/crm/admin/remove",
      "/api/v1/crm/companies",
      "/api/v1/crm/companies/{id}",
      "/api/v1/crm/deals",
      "/api/v1/crm/deals/{id}",
      "/api/v1/crm/notes",
      "/api/v1/crm/notes/{id}",
      "/api/v1/crm/people",
      "/api/v1/crm/people/{id}",
      "/api/v1/crm/status",
    ],
    schemas: [
      "CrmCompany",
      "CrmCompanyPage",
      "CrmDeal",
      "CrmDealPage",
      "CrmNote",
      "CrmNotePage",
      "CrmPerson",
      "CrmPersonPage",
      "CrmPurgeBody",
      "CrmStatus",
    ],
    tags: ["CRM"],
  },
  // 0.3.0: the Audit module, new as a whole: the audit log, read only.
  audit: {
    paths: ["/api/v1/audit"],
    schemas: ["AuditLogEntry", "AuditLogPage"],
    tags: ["audit"],
  },
  // 0.3.0: people.delete takes an optional receiver for the person's Drive files, answered with 400 or 502 only when given.
  people: {
    parameters: { "DELETE /api/v1/people/{id}": ["receiver"] },
    responses: { "DELETE /api/v1/people/{id}": ["400", "502"] },
  },
  // 0.3.0: several assignees per task.
  tasks: {
    paths: ["/api/v1/tasks/items/{task}/assignees/{person}"],
    properties: { Task: ["assignee_ids"], NewTask: ["assignee_ids"], TaskPatch: ["assignee_ids"] },
  },
  // 0.3.0: docs.page_get carries the page's labels, as does every other page answer.
  docs: {
    properties: { DocsPage: ["labels"] },
  },
  // 0.3.0: a plugin space may say whether it is a sidebar group.
  platform: {
    properties: { ContributedSpace: ["group"] },
  },
  // 0.3.0: NDA and MNDA wording, preview and send; documents waiting for your signature.
  sign: {
    paths: [
      "/api/v1/sign/documents/{id}/nda",
      "/api/v1/sign/nda",
      "/api/v1/sign/nda-settings",
      "/api/v1/sign/nda/{kind}",
      "/api/v1/sign/nda/{kind}/preview",
      "/api/v1/sign/nda/{kind}/reset",
      "/api/v1/sign/nda/{kind}/send",
      "/api/v1/sign/waiting",
    ],
    schemas: [
      "NdaCreateBody",
      "NdaDocument",
      "NdaFieldKey",
      "NdaKind",
      "NdaList",
      "NdaPreview",
      "NdaPreviewBody",
      "NdaSendBody",
      "NdaSendResult",
      "NdaSent",
      "NdaSettings",
      "NdaSettingsBody",
      "NdaStarter",
      "NdaUpdateBody",
      "List_Waiting",
      "Waiting",
    ],
  },
};

/** `doc` without what `ADDED_SINCE_V025` lists for module `id`: the part that must still be v0.2.5's. */
export function withoutAdditions(doc: OpenApi, id: string): OpenApi {
  const added = ADDED_SINCE_V025[id];
  if (added === undefined) return doc;
  type Schema = { properties?: Record<string, unknown>; required?: string[]; allOf?: Schema[] };
  const copy = structuredClone(doc) as OpenApi & {
    paths?: Record<string, unknown>;
    components?: { schemas?: Record<string, Schema> };
    tags?: { name: string }[];
  };
  if (added.tags !== undefined && copy.tags !== undefined) {
    copy.tags = copy.tags.filter((tag) => !(added.tags ?? []).includes(tag.name));
  }
  for (const path of added.paths ?? []) delete copy.paths?.[path];
  type Operation = { parameters?: { name: string }[]; responses?: Record<string, unknown> };
  const operation = (key: string) => {
    const [method = "", path = ""] = key.split(" ");
    return (copy.paths?.[path] as Record<string, Operation> | undefined)?.[method.toLowerCase()];
  };
  for (const [key, names] of Object.entries(added.parameters ?? {})) {
    const op = operation(key);
    if (op?.parameters !== undefined) op.parameters = op.parameters.filter((one) => !names.includes(one.name));
  }
  for (const [key, codes] of Object.entries(added.responses ?? {})) {
    for (const code of codes) delete operation(key)?.responses?.[code];
  }
  for (const name of added.schemas ?? []) delete copy.components?.schemas?.[name];
  for (const [key, properties] of Object.entries(added.properties ?? {})) {
    const { schema: name, at } = propertyHolder(key);
    const schema = schemaAt(copy.components?.schemas?.[name], at) as Schema | undefined;
    if (schema === undefined) continue;
    // A schema built with `.and()` (allOf) has its own properties in its inline members.
    for (const part of [schema, ...(schema.allOf ?? [])]) {
      for (const property of properties) delete part.properties?.[property];
      if (part.required !== undefined) {
        part.required = part.required.filter((one) => !properties.includes(one));
      }
    }
  }
  return copy;
}

/** A `properties` key of [`Additions`]: the schema name and the JSON pointer inside it (`""`: the schema itself). */
export function propertyHolder(key: string): { schema: string; at: string } {
  const slash = key.indexOf("/");
  return slash < 0 ? { schema: key, at: "" } : { schema: key.slice(0, slash), at: key.slice(slash) };
}

/** The value at JSON pointer `at` inside `schema`, or `undefined` when there is none. */
export function schemaAt(schema: unknown, at: string): unknown {
  let value = schema;
  for (const token of at.split("/").slice(1)) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[token.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return value;
}

/** The golden fragment of module `id`, compact, or `undefined` when there is none. */
export function goldenFragment(id: string): string | undefined {
  const url = new URL(`${id}.json`, GOLDEN_FRAGMENTS);
  return existsSync(url) ? compactJson(readFileSync(url, "utf8")) : undefined;
}

/**
 * Expects the module's fragment to be its golden byte for byte: first as JSON (a readable diff of what
 * differs), then as bytes (key order and number text). `golden` defaults to the golden of the module's id,
 * which is then compared with the fragment less what the module added since (`ADDED_SINCE_V025`).
 */
export function expectOpenApiMatchesGolden(module: ModuleSpec | OpenApi, golden?: string): void {
  const doc = "openapi" in module && typeof module.openapi === "function" ? module.openapi() : (module as OpenApi);
  const id = "id" in module && typeof module.id === "string" ? module.id : undefined;
  const want = golden ?? (id === undefined ? undefined : goldenFragment(id));
  if (want === undefined) {
    throw new Error(`no golden OpenAPI fragment for ${id ?? "this document"}`);
  }
  const got = fragmentBytes(golden === undefined && id !== undefined ? withoutAdditions(doc, id) : doc);
  expect(JSON.parse(got) as unknown).toEqual(JSON.parse(want) as unknown);
  expect(got).toBe(want);
}

/** JSON text without the whitespace a pretty printer puts outside strings. */
export function compactJson(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] as string;
    if (inString) {
      out += c;
      if (c === "\\") {
        i += 1;
        out += text[i] ?? "";
      } else if (c === '"') {
        inString = false;
      }
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c !== " " && c !== "\n" && c !== "\r" && c !== "\t") {
      out += c;
    }
  }
  return out;
}
