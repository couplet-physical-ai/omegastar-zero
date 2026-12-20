import { describe, expect, test } from "bun:test";

import * as Y from "yjs";

import { OmzError } from "../../core/index.ts";

import { decodeStateVector, stateVector } from "./content_routes.ts";

const BASE64 = "sv must be standard base64: ";
const LIB0 = "sv is not a lib0 v1 state vector: ";

// The step that refused `raw` (`base64` or `lib0`), or the state vector it reads as.
function read(raw: string): "base64" | "lib0" | Map<number, number> {
  try {
    return stateVector(raw);
  } catch (e) {
    if (e instanceof OmzError && e.kind === "bad_request" && e.code === "docs_bad_state_vector") {
      if (e.message.startsWith(BASE64)) return "base64";
      if (e.message.startsWith(LIB0)) return "lib0";
    }
    throw e;
  }
}

describe("content routes", () => {
  test("a state vector is standard base64 of lib0 v1", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "hi");
    const sv = Y.encodeStateVector(doc);
    const raw = Buffer.from(sv).toString("base64");
    expect(stateVector(raw)).toEqual(Y.decodeStateVector(sv));
    for (const bad of ["***", Buffer.from([0xff, 0xff, 0xff]).toString("base64")]) {
      let refused: unknown = null;
      try {
        stateVector(bad);
      } catch (e) {
        refused = e;
      }
      expect(refused, bad).toBeInstanceOf(OmzError);
      expect([(refused as OmzError).kind, (refused as OmzError).code], bad).toEqual([
        "bad_request",
        "docs_bad_state_vector",
      ]);
    }
  });

  test("sv is read as the base64 crate's STANDARD engine reads it", () => {
    // Padded, canonical, no whitespace: what base64 0.22 accepts goes on to the state vector.
    expect(read("")).toBe("lib0");
    expect(read("aGk=")).toBe("lib0");
    expect(read("AAAAAAAA")).toEqual(new Map());
    for (const refused of ["aGk", "aGl=", "a", "aGk=\n", " AAAA", "aG=k", "=AAA", "A=AAAAAA", "-_8=", "AAAA\u00e9"]) {
      expect(read(refused), JSON.stringify(refused)).toBe("base64");
    }
  });

  test("state vectors decode as yrs decodes them", () => {
    const sv = decodeStateVector(new Uint8Array([2, 5, 3, 0x81, 0x01, 1]));
    expect(sv).toEqual({
      ok: true,
      value: new Map([
        [5, 3],
        [129, 1],
      ]),
    });
    expect(decodeStateVector(new Uint8Array([])).ok).toBe(false);
    expect(decodeStateVector(new Uint8Array(11).fill(0x80)).ok).toBe(false);
  });
});
