import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  deserializeJson,
  deserializeJsonText,
  serde,
  string,
  u8,
} from "../../core/index.ts";
import { podSchema } from "./rollout.ts";

/// `refused` when `run` throws (the error text follows the library), `read` when it returns.
function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return "refused";
  }
  return "read";
}

// The shapes lib/ reads (job.json's `Side`, `Requester` and `Outcome`), as core serde schemas. Every input below
// is accepted or refused as serde_json 1.0.157 / serde_derive 1.0.230 did (a throwaway Rust build of the same
// types).
const side = serde(z.object({ version: string(), dir: string() }), { name: "Side" });
const requester = serde(z.object({ kind: string(), person: string().nullish() }), { name: "Requester" });
const outcome = serde(z.enum(["done", "rolled_back", "failed"]), { name: "Outcome" });
const read = <S extends z.ZodType>(text: string, schema: S) => deserializeJsonText(text, schema);

describe("core serde accepts and refuses what serde_json did for lib's shapes", () => {
  test("a struct reads from a map or a list, with serde_derive's errors", () => {
    expect(read('{"dir":"/d","x":[1,{"a":null}],"version":"1"}', side)).toEqual({ version: "1", dir: "/d" });
    expect(read('["1","/d"]', side)).toEqual({ version: "1", dir: "/d" });
    expect(read('{"kind":"user"}', requester)).toEqual({ kind: "user" });
    expect(failure(() => read("[]", requester))).toBe("refused");
    expect(failure(() => read('["1"]', side))).toBe("refused");
    expect(failure(() => read('["1","/d","x"]', side))).toBe("refused");
    expect(failure(() => read('{"version":"1"}', side))).toBe("refused");
    expect(failure(() => read('{"version":"1","version":"2"}', side))).toBe("refused");
    expect(failure(() => read('"/srv"', side))).toBe("refused");
    expect(failure(() => read('{"version":1.0e3,"dir":""}', side))).toBe("refused");
    expect(failure(() => read("[256]", z.array(u8())))).toBe("refused");
  });

  test("a unit enum reads as a string or a one-key map", () => {
    expect(read('"done"', outcome)).toBe("done");
    expect(read('{"failed" : null }', outcome)).toBe("failed");
    expect(failure(() => read('"won"', outcome))).toBe("refused");
    expect(failure(() => read("3", outcome))).toBe("refused");
    expect(failure(() => read("", outcome))).toBe("refused");
    expect(failure(() => read('{"done":1}', outcome))).toBe("refused");
    expect(failure(() => read('{"done":null', outcome))).toBe("refused");
    expect(failure(() => read('{"done":null,}', outcome))).toBe("refused");
    expect(failure(() => read("{}", outcome))).toBe("refused");
    expect(failure(() => read("{1:null}", outcome))).toBe("refused");
    expect(failure(() => read("{", outcome))).toBe("refused");
    expect(failure(() => read('{"x":null}', serde(z.enum(["a", "b"]), { name: "E" })))).toBe("refused");
  });

  test("strings from bytes are checked for UTF-8, in ignored values too", () => {
    expect(failure(() => deserializeJson(Uint8Array.from([0x22, 0x61, 0xff, 0x22]), string(), { paths: false }))).toBe("refused");
    // An ignored value is checked too, as the whole document is parsed first (serde_json skipped it; release notes).
    const s = serde(z.object({ a: string() }), { name: "S" });
    const bytes = Uint8Array.from([...Buffer.from('{"x":"'), 0xff, ...Buffer.from('","a":"b"}')]);
    expect(failure(() => deserializeJson(bytes, s, { paths: false }))).toBe("refused");
    expect(deserializeJson(Buffer.from('{"x":"y","a":"b"}'), s, { paths: false })).toEqual({ a: "b" });
  });

  test("a #[serde(default)] struct fills what is missing and skips what it does not know", () => {
    expect(read('{"status":{"phase":"Running","x":1},"y":[]}', podSchema)).toEqual({
      metadata: { name: "", annotations: {}, labels: {} },
      status: { phase: "Running", conditions: [] },
    });
    expect(read("[]", podSchema).metadata.name).toBe("");
    expect(failure(() => read('{"metadata":{"generation":1.5}}', podSchema))).toBe("refused");
  });
});
