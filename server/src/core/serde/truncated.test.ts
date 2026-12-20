import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { deserializeJson, SerdeError } from "./index.ts";

const strict = z.object({ name: z.string(), pinned: z.array(z.string()).optional() }).strict();
const loose = z.object({ name: z.string(), count: z.number().optional() });
const inner = z.object({ b: z.number(), c: z.number().optional() }).strict();
const nested = z.object({ inner: inner.optional(), items: z.array(inner).optional() });

/// The error `text` gets as a body of `schema`: its kind and message.
function refusal(schema: z.ZodType, text: string): [string, string] {
  try {
    deserializeJson(new TextEncoder().encode(text), schema);
  } catch (e) {
    if (e instanceof SerdeError) return [e.kind, e.message];
    throw e;
  }
  throw new Error("accepted");
}

// serde_json reads a body in text order, so the first problem it meets decides 422 (data) or 400 (syntax, eof).
describe("a body that breaks off or turns malformed", () => {
  test("an unknown field read before the break is a type error (422), as in v0.2.5", () => {
    expect(refusal(strict, '{"a":')[0]).toBe("data");
    expect(refusal(strict, '{"a":')[1]).toContain("`a` is not a known field");
    expect(refusal(strict, '{"pinned":[],"x":nul}')[0]).toBe("data");
    expect(refusal(strict, '{"name":"n","x":[1,')[0]).toBe("data");
  });

  test("an unknown field of a nested struct read before the break is a type error (422)", () => {
    expect(refusal(nested, '{"inner":{"b":1,"zz":')).toEqual(["data", "inner.zz: `zz` is not a known field; known fields: `b`, `c`"]);
    expect(refusal(nested, '{"items":[{"b":1},{"b":2,"zz":[')[0]).toBe("data");
    expect(refusal(nested, '{"inner":{"b":"s","c":')[0]).toBe("data");
    expect(refusal(nested, '{"inner":{"b":1,"c":')[0]).not.toBe("data");
    expect(refusal(nested, '{"items":[{"b":1},{"c":')[0]).not.toBe("data");
  });

  test("a wrong type before the break is a type error (422)", () => {
    expect(refusal(loose, '{"name":5,"count":')[0]).toBe("data");
  });

  test("a break with nothing wrong before it stays a syntax error (400)", () => {
    const bodies: [z.ZodType, string][] = [
      [strict, '{"name":'],
      [strict, '{"name":"n",'],
      [strict, '{"pinned":["a",'],
      [loose, '{"a":'],
      [loose, '{"name":"n","count":nul}'],
      [strict, "{"],
      [strict, "nul"],
    ];
    for (const [schema, body] of bodies) expect([body, refusal(schema, body)[0]]).not.toEqual([body, "data"]);
  });
});
