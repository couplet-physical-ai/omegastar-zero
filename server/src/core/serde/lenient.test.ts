// serde_json skips an ignored value without checking UTF-8, surrogates, number range or depth (v0.2.5).
// Where the type reads the value, the refusal stands.

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { deserializeJson, fromStr, SerdeError, serde, string, value } from "./index.ts";

const Named = serde(z.object({ name: string() }), { name: "Named" });
const Loose = serde(z.object({ name: string(), z: value() }), { name: "Loose" });

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return `${e.kind}: ${e.message}`;
    throw e;
  }
  throw new Error("no error");
}

const bytes = (...parts: (string | number)[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "number" ? [p] : [...Buffer.from(p)])));

describe("refusals inside an ignored value", () => {
  test("are skipped", () => {
    expect(fromStr(Named, '{"name":"a","x":"\\ud800"}')).toEqual({ name: "a" });
    expect(fromStr(Named, '{"name":"a","x":1e999}')).toEqual({ name: "a" });
    expect(fromStr(Named, `{"name":"a","x":${"[".repeat(200)}${"]".repeat(200)}}`)).toEqual({ name: "a" });
    expect(fromStr(Named, '{"name":"a","z":{"\\ud800":1}}')).toEqual({ name: "a" });
    expect(deserializeJson(bytes('{"name":"a","x":"', 0xff, '"}'), Named)).toEqual({ name: "a" });
  });

  test("stand where the value is read", () => {
    expect(refusal(() => fromStr(Named, '{"name":"\\ud800"}'))).toStartWith("syntax: unpaired surrogate");
    expect(refusal(() => fromStr(Named, '{"\\ud800":1,"name":"a"}'))).toStartWith("syntax: unpaired surrogate");
    expect(refusal(() => fromStr(Loose, '{"name":"a","z":1e999}'))).toStartWith("syntax: number does not fit");
    expect(refusal(() => fromStr(Loose, '{"name":"a","z":{"\\ud800":1}}'))).toStartWith("syntax: unpaired surrogate");
    expect(refusal(() => fromStr(Loose, `{"name":"a","z":${"[".repeat(200)}${"]".repeat(200)}}`))).toStartWith("syntax: nested");
    expect(refusal(() => deserializeJson(bytes('{"name":"', 0xff, '"}'), Named))).toStartWith("syntax:");
    expect(refusal(() => deserializeJson(bytes(0xef, 0xbb, 0xbf, '{"name":"a","x":1e999}'), Named))).toStartWith("syntax:");
    expect(refusal(() => fromStr(Named, '{"name":1e999}'))).toStartWith("syntax: number does not fit");
    // An untagged enum buffers the whole value, so serde_json read the unknown field too.
    const Either = serde(z.union([Named, z.string()]), { name: "Either", untagged: true });
    expect(refusal(() => fromStr(Either, '{"name":"a","x":1e999}'))).toStartWith("syntax: number does not fit");
  });
});

describe("types with a tuple", () => {
  test("a tuple without a rest element refuses a bad body as before", () => {
    const pair = z.tuple([z.string(), z.string()]);
    expect(() => deserializeJson(new TextEncoder().encode("nonsense"), pair)).toThrow(SerdeError);
    expect(() => deserializeJson(Uint8Array.of(0x5b, 0x22, 0xff, 0x22, 0x5d), pair)).toThrow(SerdeError);
    expect(() => deserializeJson(new TextEncoder().encode('["\\ud800","a"]'), pair)).toThrow(SerdeError);
  });
});
