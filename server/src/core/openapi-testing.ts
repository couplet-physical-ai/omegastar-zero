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

/** The golden fragment of module `id`, compact, or `undefined` when there is none. */
export function goldenFragment(id: string): string | undefined {
  const url = new URL(`${id}.json`, GOLDEN_FRAGMENTS);
  return existsSync(url) ? compactJson(readFileSync(url, "utf8")) : undefined;
}

/**
 * Expects the module's fragment to be its golden byte for byte: first as JSON (a readable diff of what
 * differs), then as bytes (key order and number text). `golden` defaults to the golden of the module's id.
 */
export function expectOpenApiMatchesGolden(module: ModuleSpec | OpenApi, golden?: string): void {
  const doc = "openapi" in module && typeof module.openapi === "function" ? module.openapi() : (module as OpenApi);
  const id = "id" in module && typeof module.id === "string" ? module.id : undefined;
  const want = golden ?? (id === undefined ? undefined : goldenFragment(id));
  if (want === undefined) {
    throw new Error(`no golden OpenAPI fragment for ${id ?? "this document"}`);
  }
  const got = fragmentBytes(doc);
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
