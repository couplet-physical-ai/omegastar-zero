import { describe, expect, test } from "bun:test";
import type { z } from "zod";

import { deserializeJsonText, SerdeError } from "../../core/index.ts";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { ApiUpdateSchema, NewApiSchema, ValidateBodySchema } from "./apis/manage.ts";
import { AudienceSchema } from "./audience.ts";
import { LayoutSchema, MyOverlaySchema, OverlayPutSchema } from "./layout/model.ts";
import { ManifestSchema, PluginPatchSchema, PluginPutSchema, RemoteVersionSchema } from "./plugins/model.ts";
import { SettingValueSchema } from "./settings.ts";

/** The schemas the handlers read request bodies with, which openapi.ts registers. */
const REQUESTS: Record<string, z.ZodType> = {
  NewApi: NewApiSchema,
  ApiUpdate: ApiUpdateSchema,
  ValidateBody: ValidateBodySchema,
  Audience: AudienceSchema,
  Layout: LayoutSchema,
  MyOverlay: MyOverlaySchema,
  OverlayPut: OverlayPutSchema,
  Manifest: ManifestSchema,
  PluginPatch: PluginPatchSchema,
  PluginPut: PluginPutSchema,
  RemoteVersion: RemoteVersionSchema,
  SettingValue: SettingValueSchema,
};

type Node = z.ZodType & {
  meta(): unknown;
  def: Record<string, unknown>;
};

/** Every schema reachable from `schema` with its metadata (serde's included), as JSON text, in walk order. */
function metadata(schema: z.ZodType): string[] {
  const seen = new Set<unknown>();
  const out: string[] = [];
  const walk = (node: unknown, path: string): void => {
    if (typeof node !== "object" || node === null || seen.has(node) || !("def" in node)) return;
    seen.add(node);
    const zod = node as Node;
    out.push(`${path} ${String(zod.def.type)} ${JSON.stringify(zod.meta() ?? null)}`);
    const def = zod.def;
    if (def.type === "object") {
      const shape = (zod as unknown as { shape: Record<string, unknown> }).shape;
      for (const key of Object.keys(shape)) walk(shape[key], `${path}.${key}`);
    }
    for (const key of ["innerType", "element", "keyType", "valueType", "in", "out"]) walk(def[key], `${path}/${key}`);
    if (Array.isArray(def.options)) def.options.forEach((option, i) => walk(option, `${path}|${i}`));
  };
  walk(schema, "");
  return out;
}

/** Request bodies read with defaults left out and `Option`s sent as `null`. */
const CASES: [z.ZodType, string][] = [
  [PluginPutSchema, '{"name":"Board"}'],
  [PluginPutSchema, '{"name":"Board","icon":null}'],
  [PluginPatchSchema, '{"enabled":null,"audience":null,"current_version":null}'],
  [RemoteVersionSchema, '{"url":"https://x/remoteEntry.js","manifest":null}'],
  [OverlayPutSchema, '{"name":"o","scope":"org","ops":[]}'],
  [MyOverlaySchema, '{"ops":[]}'],
  [AudienceSchema, "{}"],
  [LayoutSchema, "{}"],
  [ValidateBodySchema, '{"slug":"a","spec":1}'],
  [NewApiSchema, '{"slug":"a","spec":{"title":"T","fields":{}}}'],
  [ApiUpdateSchema, '{"spec":{"title":"T","fields":{}},"revision":null}'],
  [SettingValueSchema, '{"value":null}'],
  [SettingValueSchema, "{}"],
];

/** What each case reads to, or the error it fails with. */
function readAll(): unknown[] {
  return CASES.map(([schema, text]) => {
    try {
      return deserializeJsonText(text, schema);
    } catch (error) {
      return `error: ${String(error)}`;
    }
  });
}

describe("openapi", () => {
  test("generating the fragment leaves the request schemas as they validate", async () => {
    const before = Object.fromEntries(Object.entries(REQUESTS).map(([name, schema]) => [name, metadata(schema)]));
    const read = readAll();
    const { openapi } = await import("./openapi.ts");
    const { spec } = await import("./index.ts");
    expect(spec().openapi).toBe(openapi);
    openapi();
    const after = Object.fromEntries(Object.entries(REQUESTS).map(([name, schema]) => [name, metadata(schema)]));
    expect(after).toEqual(before);
    expect(readAll()).toEqual(read);
    // The serde metadata is there to begin with.
    expect(before.PluginPut?.[0]).toContain('"serde"');
  });

  test("openapi fragment", async () => {
    const { spec } = await import("./index.ts");
    expectOpenApiMatchesGolden(spec());
  });

  test("each call hands out a fresh copy", async () => {
    const { openapi } = await import("./openapi.ts");
    const doc = openapi();
    doc.info.title = "changed";
    expect(openapi().info.title).toBe("omz-platform");
  });

  test("request bodies still read serde defaults and null options", async () => {
    await import("./openapi.ts");
    // `#[serde(default)]` fields left out.
    expect(deserializeJsonText('{"name":"Board"}', PluginPutSchema)).toEqual({ name: "Board", description: "" });
    expect(deserializeJsonText('{"name":"o","scope":"org","ops":[]}', OverlayPutSchema)).toEqual({
      name: "o",
      scope: "org",
      audience: { everyone: false, people: [], roles: [], groups: [] },
      priority: 0,
      enabled: true,
      locked: false,
      ops: [],
    });
    expect(deserializeJsonText('{"ops":[]}', MyOverlaySchema)).toEqual({ ops: [], revision: 0n });
    expect(deserializeJsonText("{}", AudienceSchema)).toEqual({ everyone: false, people: [], roles: [], groups: [] });
    expect(deserializeJsonText('{"slug":"a","spec":1}', ValidateBodySchema)).toEqual({ slug: "a", spec: 1, drop: [] });
    const update = deserializeJsonText('{"spec":{"title":"T","fields":{}}}', ApiUpdateSchema) as Record<string, unknown>;
    expect([update.note, update.drop]).toEqual(["", []]);
    const created = deserializeJsonText('{"slug":"a","spec":{"title":"T","fields":{}}}', NewApiSchema);
    expect(created.note).toBe("");
    expect(deserializeJsonText("{}", LayoutSchema)).toEqual({
      schema: "",
      revision: "",
      base: "",
      global: [],
      spaces: [],
      pages: {},
      warnings: [],
    });
    // `Option` fields sent as `null` are `None`, which core's serde layer leaves out.
    expect(deserializeJsonText('{"enabled":null,"audience":null,"current_version":null}', PluginPatchSchema)).toEqual({});
    expect(deserializeJsonText('{"name":"Board","icon":null}', PluginPutSchema)).toEqual({ name: "Board", description: "" });
    expect(deserializeJsonText('{"url":"https://x/remoteEntry.js","manifest":null}', RemoteVersionSchema)).toEqual({
      url: "https://x/remoteEntry.js",
    });
    const nullRevision = deserializeJsonText('{"spec":{"title":"T","fields":{}},"revision":null}', ApiUpdateSchema);
    expect(nullRevision.revision ?? null).toBeNull();
    // A required JSON value is still required, `null` included as a value.
    expect(deserializeJsonText('{"value":null}', SettingValueSchema)).toEqual({ value: null });
    expect(() => deserializeJsonText("{}", SettingValueSchema)).toThrow(SerdeError);
  });
});
