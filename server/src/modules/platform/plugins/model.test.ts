// model.rs has no Rust tests; these pin the serde behaviour the schemas and serializers reproduce.

import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { deserializeJsonText, jsonText, parseJson, SerdeError } from "../../../core/index.ts";
import {
  compareKeys,
  defaultManifest,
  fromJson,
  MANIFEST_FILE,
  manifestJson,
  ManifestSchema,
  type PluginInput,
  pluginInputJson,
  PluginInputSchema,
  PluginPatchSchema,
  PluginPutSchema,
  type PluginSummary,
  PluginSummarySchema,
  PluginVersionSchema,
  RemoteVersionSchema,
  serializeManifest,
  serializePluginInput,
  serializePluginPatch,
  serializePluginSummary,
} from "./model.ts";

/** `serde_json::from_str::<T>(text)` through core's serde layer. */
function read<S extends z.ZodType>(schema: S, text: string): z.output<S> {
  return deserializeJsonText(text, schema);
}

/** Whether `text` is refused (a `SerdeError`); its wording follows the reader and is not compared. */
function refuses(schema: z.ZodType, text: string): boolean {
  try {
    read(schema, text);
    return false;
  } catch (error) {
    if (error instanceof SerdeError) return true;
    throw error;
  }
}

/** A manifest contributing one space with this `index` (JSON text). */
function spaceAt(index: string): string {
  return `{"contributes":{"spaces":[{"id":"a","name":"A","home":"h","index":${index}}]}}`;
}

const INPUT =
  '{"id":"tasks","version":"1.0.0","digest":"abc","remote":{"name":"tasks","entry":"/e.js"},"exposes":{},' +
  '"contributes":{},"settings":{"b":1,"a":{"d":[{"z":1,"y":2}],"c":null},"f":1.5,"g":1e21},"status":"installed"}';

/** A version whose `created_at` is `text`. */
function versionAt(text: string): string {
  return `{"version":"1","digest":"d","source":{"kind":"upload"},"created_at":${JSON.stringify(text)}}`;
}

describe("plugin model", () => {
  test("a___proto___map_key_stays_a_key", () => {
    // serde's `BTreeMap<String, Expose>` keeps any key; a JS map writer must not turn `__proto__` into a prototype.
    const text = '{"exposes":{"__proto__":{"kind":"page"},"a":{"kind":"widget"}}}';
    const manifest = deserializeJsonText(text, ManifestSchema);
    expect(Object.keys(manifest.exposes)).toEqual(["__proto__", "a"]);
    const want = '{"exposes":{"__proto__":{"kind":"page"},"a":{"kind":"widget"}},"contributes":{}}';
    expect(jsonText(serializeManifest(manifest))).toBe(want);
    expect(manifestJson(manifest)).toBe(want);
    const input = deserializeJsonText(
      '{"id":"acme.board","version":"1.0.0","digest":"d","remote":{"entry":"e.js","name":"acme"},' +
        '"exposes":{"__proto__":{"kind":"page"}},"contributes":{},"settings":{"__proto__":1},"status":"installed"}',
      PluginInputSchema,
    );
    const written = pluginInputJson(input);
    expect(written).toContain('"exposes":{"__proto__":{"kind":"page"}}');
    expect(written).toContain('"settings":{"__proto__":1}');
  });

  test("an empty manifest parses to the default and writes the keys serde always writes", () => {
    expect(MANIFEST_FILE).toBe("omegastar-plugin.json");
    const manifest = read(ManifestSchema, '{"unknown":true}');
    expect(manifest).toEqual(defaultManifest());
    expect(manifestJson(manifest)).toBe('{"exposes":{},"contributes":{}}');
    expect(serializeManifest(manifest)).toEqual({ exposes: {}, contributes: {} });
  });

  test("manifests read null options, refuse null lists and write in declaration order", () => {
    const manifest = read(
      ManifestSchema,
      '{"requires":["x.tasks:read"],"contributes":{"nav":[{"space":"s","page":"p","index":-3,"label":null}],' +
        '"spaces":[{"id":"s","name":"S","home":"p"}]},' +
        '"exposes":{"./b":{"kind":"page"},"10":{"kind":"widget"},"9":{"kind":"section"}},' +
        '"remote":{"entry":"remoteEntry.js"},"version":null}',
    );
    expect(manifest.version ?? null).toBeNull();
    expect(manifestJson(manifest)).toBe(
      '{"remote":{"entry":"remoteEntry.js"},"exposes":{"./b":{"kind":"page"},"10":{"kind":"widget"},"9":{"kind":"section"}},' +
        '"contributes":{"spaces":[{"id":"s","name":"S","home":"p"}],"nav":[{"space":"s","page":"p","index":-3}]},' +
        '"requires":["x.tasks:read"]}',
    );
    expect(refuses(ManifestSchema, '{"requires":null}')).toBe(true);
    expect(refuses(ManifestSchema, '{"exposes":{"./a":{"kind":"Page"}}}')).toBe(true);
    expect(refuses(ManifestSchema, '{"contributes":{"nav":[{"space":"s","page":"p","index":1.5}]}}')).toBe(true);
    expect(refuses(ManifestSchema, '{"contributes":{"spaces":[{"id":"s","name":"S"}]}}')).toBe(true);
    expect(refuses(ManifestSchema, '{"version":1}')).toBe(true);
  });

  test("plugin inputs need every key and sort their settings", () => {
    const input: PluginInput = read(PluginInputSchema, INPUT);
    expect(pluginInputJson(input)).toBe(
      '{"id":"tasks","version":"1.0.0","digest":"abc","remote":{"name":"tasks","entry":"/e.js"},"exposes":{},' +
        '"contributes":{},"settings":{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1,"f":1.5,"g":1e+21},"status":"installed"}',
    );
    expect(jsonText(serializePluginInput(input))).toBe(pluginInputJson(input));
    expect(JSON.stringify(serializePluginInput(input))).toBe(pluginInputJson(input));
    const fromDb = { ...input, settings: parseJson('{"n":18446744073709551615,"x":1.0}') as Record<string, unknown> };
    expect(pluginInputJson(fromDb)).toContain('"settings":{"n":18446744073709551615,"x":1.0}');
    expect(refuses(PluginInputSchema, INPUT.replace(',"settings":{"b":1,"a":{"d":[{"z":1,"y":2}],"c":null},"f":1.5,"g":1e21}', ""))).toBe(true);
    expect(refuses(PluginInputSchema, INPUT.replace('"installed"', '"gone"'))).toBe(true);
  });

  test("summaries keep a null current version and skip a missing icon", () => {
    const summary: PluginSummary = read(
      PluginSummarySchema,
      '{"id":"tasks","name":"Tasks","description":"","enabled":true,"audience":{},"contributes":{},' +
        '"versions":[{"version":"1","digest":"d","source":{"kind":"upload"},"created_at":"2026-12-19T10:00:00.123456Z"}]}',
    );
    expect(summary.current_version ?? null).toBeNull();
    expect(JSON.stringify(serializePluginSummary(summary))).toBe(
      '{"id":"tasks","name":"Tasks","description":"","enabled":true,' +
        '"audience":{"everyone":false,"people":[],"roles":[],"groups":[]},"current_version":null,"contributes":{},' +
        '"versions":[{"version":"1","digest":"d","source":{"kind":"upload"},"created_at":"2026-12-19T10:00:00.123456Z"}]}',
    );
  });

  test("version times read as chrono's DateTime<Utc>", () => {
    const at = versionAt;
    expect(read(PluginVersionSchema, at("2026-12-19T10:00:00.5+02:00")).created_at).toBe("2026-12-19T08:00:00.500Z");
    expect(read(PluginVersionSchema, at("2026-12-19 10:00:00Z")).created_at).toBe("2026-12-19T10:00:00Z");
    expect(refuses(PluginVersionSchema, at("yesterday"))).toBe(true);
    expect(refuses(PluginVersionSchema, at("2026-12-19"))).toBe(true);
  });

  test("request bodies take their defaults", () => {
    expect(read(PluginPutSchema, '{"name":"Tasks"}')).toEqual({ name: "Tasks", description: "" });
    expect(refuses(PluginPutSchema, '{"description":"x"}')).toBe(true);
    const patch = read(PluginPatchSchema, '{"audience":{"everyone":true},"current_version":null}');
    expect(serializePluginPatch(patch)).toEqual({
      audience: { everyone: true, people: [], roles: [], groups: [] },
    });
    expect(serializePluginPatch(read(PluginPatchSchema, '{"enabled":false}'))).toEqual({ enabled: false });
    expect(refuses(PluginPatchSchema, '{"enabled":"yes"}')).toBe(true);
    expect(read(RemoteVersionSchema, '{"url":"https://x/remoteEntry.js"}').manifest ?? null).toBeNull();
    expect(refuses(RemoteVersionSchema, '{"manifest":null}')).toBe(true);
  });

  test("manifest indexes read as serde reads an i64", () => {
    const big = read(ManifestSchema, spaceAt("9007199254740993"));
    expect(manifestJson(big)).toBe(
      '{"exposes":{},"contributes":{"spaces":[{"id":"a","name":"A","home":"h","index":9007199254740993}]}}',
    );
    expect(JSON.stringify(serializeManifest(big))).toBe(manifestJson(big));
    expect(refuses(ManifestSchema, spaceAt("1.0"))).toBe(true);
    expect(refuses(ManifestSchema, spaceAt("9223372036854775808"))).toBe(true);
    // A stored manifest reads the same way (sqlx's `Json<Manifest>`).
    expect(manifestJson(fromJson(ManifestSchema, parseJson(spaceAt("-9223372036854775808"))))).toContain(
      '"index":-9223372036854775808',
    );
    expect(() => fromJson(ManifestSchema, parseJson(spaceAt("2.0")))).toThrow(SerdeError);
    // Both `index` fields (`ContributedSpace`, `ContributedNav`) stay exact at 2^53 + 1 and the `i64` bounds,
    // from a body and from a stored value, and are written as plain integers.
    for (const n of ["9007199254740993", "-9007199254740993", "9223372036854775807", "-9223372036854775808"]) {
      const text =
        '{"exposes":{},"contributes":{"spaces":[{"id":"a","name":"A","home":"h","index":' +
        n +
        '}],"nav":[{"space":"a","page":"h","index":' +
        n +
        "}]}}";
      const body = read(ManifestSchema, text);
      expect(body.contributes?.spaces?.[0]?.index).toBe(BigInt(n));
      expect(body.contributes?.nav?.[0]?.index).toBe(BigInt(n));
      expect(manifestJson(body)).toBe(text);
      expect(manifestJson(fromJson(ManifestSchema, parseJson(text)))).toBe(text);
    }
    expect(refuses(ManifestSchema, spaceAt("-9223372036854775809"))).toBe(true);
    // A settings value that is a float stays one, `-0.0` included.
    const input = read(PluginInputSchema, INPUT.replace('{"b":1,"a":{"d":[{"z":1,"y":2}],"c":null},"f":1.5,"g":1e21}', '{"z":-0.0,"y":2.0}'));
    expect(pluginInputJson(input)).toContain('"settings":{"y":2.0,"z":-0.0}');
    expect(refuses(PluginInputSchema, INPUT.replace('{"b":1,"a":{"d":[{"z":1,"y":2}],"c":null},"f":1.5,"g":1e21}', "1.0"))).toBe(true);
  });

  test("a space's optional group flag is kept, and a manifest without it writes the same bytes as before", () => {
    const old = '{"exposes":{},"contributes":{"spaces":[{"id":"procure","name":"Procurement","icon":"box","home":"home"}]}}';
    expect(manifestJson(read(ManifestSchema, old))).toBe(old);
    for (const flag of ["true", "false"]) {
      const text = `{"exposes":{},"contributes":{"spaces":[{"id":"a","name":"A","home":"h","index":2,"group":${flag}}]}}`;
      const manifest = read(ManifestSchema, text);
      expect(manifest.contributes.spaces[0]?.group).toBe(flag === "true");
      expect(manifestJson(manifest)).toBe(text);
      expect(manifestJson(fromJson(ManifestSchema, parseJson(text)))).toBe(text);
      const input = read(PluginInputSchema, INPUT.replace('"contributes":{}', `"contributes":${text.slice('{"exposes":{},"contributes":'.length, -1)}`));
      expect(pluginInputJson(input)).toContain(`"group":${flag}`);
    }
    const unset = read(ManifestSchema, '{"contributes":{"spaces":[{"id":"a","name":"A","home":"h","group":null}]}}');
    expect(manifestJson(unset)).toBe('{"exposes":{},"contributes":{"spaces":[{"id":"a","name":"A","home":"h"}]}}');
    expect(refuses(ManifestSchema, '{"contributes":{"spaces":[{"id":"a","name":"A","home":"h","group":"yes"}]}}')).toBe(true);
  });

  test("map keys sort by byte order", () => {
    expect(["b", "B", "a", "\u{1F600}", "\uFF5E", "10", "9"].toSorted(compareKeys)).toEqual([
      "10",
      "9",
      "B",
      "a",
      "b",
      "\uFF5E",
      "\u{1F600}",
    ]);
  });
});
