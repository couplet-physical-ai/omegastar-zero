// The cases lib/runtime/serde.ts was checked with, run through the core layer.
// They came from a Rust build of the same types with serde_json 1.0.157, serde_derive 1.0.230 and chrono 0.4.45.
// `fromStr` is `serde_json::from_str`.
// The tests check what is accepted and refused, and the values.
// Texts are zod's, the glue's own, or json.ts's syntax errors.

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { datetime, deserializeJson, fromStr, parseDateTime, SerdeError, serde, string, u8 } from "./index.ts";

function kindOf(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return e.kind;
    throw e;
  }
  throw new Error("no error");
}

function failure(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return e.message;
    throw e;
  }
  throw new Error("no error");
}

describe("absorbed runtime cases", () => {
  test("a struct reads from a map or a list", () => {
    const Side = serde(z.object({ version: string(), dir: string() }), { name: "Side" });
    const Requester = serde(z.object({ kind: string(), person: string().nullish() }), { name: "Requester" });
    expect(fromStr(Side, '{"dir":"/d","x":[1,{"a":null}],"version":"1"}')).toEqual({ version: "1", dir: "/d" });
    expect(fromStr(Side, '["1","/d"]')).toEqual({ version: "1", dir: "/d" });
    expect(fromStr(Requester, '{"kind":"user"}')).toEqual({ kind: "user" });
    expect(kindOf(() => fromStr(Requester, "[]"))).toBe("data");
    expect(kindOf(() => fromStr(Side, '["1"]'))).toBe("data");
    expect(kindOf(() => fromStr(Side, '["1","/d","x"]'))).toBe("syntax");
    expect(failure(() => fromStr(Side, '{"version":"1"}'))).toBe("`dir` is required");
    expect(failure(() => fromStr(Side, '{"version":"1","version":"2"}'))).toBe("`version` is given more than once");
    expect(failure(() => fromStr(Side, '"/srv"'))).toBeString();
    expect(failure(() => fromStr(Side, '{"version":1.0e3,"dir":""}'))).toBeString();
    expect(failure(() => fromStr(z.array(u8()), "[256]"))).toBeString();
  });

  test("a unit enum reads as a string or a one-key map", () => {
    const Outcome = serde(z.enum(["done", "rolled_back", "failed"]), { name: "Outcome" });
    expect(fromStr(Outcome, '"done"')).toBe("done");
    expect(fromStr(Outcome, '{"failed" : null }')).toBe("failed");
    expect(failure(() => fromStr(Outcome, '"won"'))).toBe("`won` is not a known variant; known variants: `done`, `rolled_back`, `failed`");
    // serde_json's peek error for another JSON type: a syntax error (axum 400), as for a body that is not JSON.
    expect(kindOf(() => fromStr(Outcome, "3"))).toBe("syntax");
    expect(kindOf(() => fromStr(Outcome, ""))).toBe("eof");
    expect(kindOf(() => fromStr(Outcome, '{"done":1}'))).toBe("data");
    expect(kindOf(() => fromStr(Outcome, '{"done":null'))).toBe("eof");
    expect(kindOf(() => fromStr(Outcome, '{"done":null,}'))).toBe("syntax");
    expect(kindOf(() => fromStr(Outcome, "{}"))).toBe("syntax");
    expect(kindOf(() => fromStr(serde(z.enum(["a", "b"]), { name: "AB" }), '{"x":null}'))).toBe("data");
    const one = serde(z.enum(["a"]), { name: "One" });
    expect(kindOf(() => fromStr(one, '"x"'))).toBe("data");
  });

  test("strings from bytes are checked for UTF-8", () => {
    const S = serde(z.object({ a: string() }), { name: "S" });
    const bytes = (b: number[]) => deserializeJson(Uint8Array.from(b), S, { paths: false });
    expect(kindOf(() => bytes([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0x61, 0xff, 0x22, 0x7d]))).toBe("syntax");
    // Also inside an ignored value (release notes: serde_json checked only the strings it read).
    expect(kindOf(() => bytes([...Buffer.from('{"x":"'), 0xff, ...Buffer.from('","a":"b"}')]))).toBe("syntax");
  });

  test("DateTime<Utc> parses as chrono's relaxed RFC 3339 and writes back in UTC", () => {
    const cases: [string, string][] = [
      ["2026-12-19t10:00:00z", "2026-12-19T10:00:00Z"],
      ["2026-12-19 10:00:00+01:00", "2026-12-19T09:00:00Z"],
      ["2026-12-19T10:00:00.5-05:30", "2026-12-19T15:30:00.500Z"],
      ["2026-12-19T10:00:00.123+0100", "2026-12-19T09:00:00.123Z"],
      ["2026-12-19T10:00:00 UTC", "2026-12-19T10:00:00Z"],
      ["2016-12-31T23:59:60.5+01:00", "2016-12-31T22:59:60.500Z"],
      ["2026-12-19T10:00:00.1234567891234Z", "2026-12-19T10:00:00.123456789Z"],
      ["-0001-12-19T10:00:00Z", "-0001-12-19T10:00:00Z"],
      ["+10000-01-01T00:00:00Z", "+10000-01-01T00:00:00Z"],
      ["2026-12-19T10:00:00\u221205:00", "2026-12-19T15:00:00Z"],
      ["2026-12-19T10:00:00+05 : 30", "2026-12-19T04:30:00Z"],
      ["2026-12-19T10:00:00\u00a0Z", "2026-12-19T10:00:00Z"],
    ];
    for (const [text, utc] of cases) expect(parseDateTime(text)).toBe(utc);
    const errors: [string, string][] = [
      ["2026-12-19T10:00", "premature end of input"],
      ["2026-12-19T10:00:00Zx", "trailing input"],
      ["2026-12-19T10:00:00+05:60", "input is out of range"],
      ["2026-12-19T10:00:00+24:00", "input is out of range"],
      ["+262142-12-31T23:59:59-01:00", "no possible date and time matching input"],
      ["2026-12-19T10:00:00+05", "premature end of input"],
      ["yesterday", "input contains invalid characters"],
    ];
    // chrono's texts above; refused here too (data errors), with the library's text.
    for (const [text] of errors) expect(kindOf(() => fromStr(datetime(), JSON.stringify(text)))).toBe("data");
    expect(kindOf(() => fromStr(datetime(), "1"))).toBe("data");
  });
});
