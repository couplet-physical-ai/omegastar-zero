// The cases lib/runtime/serde.ts was checked with (serde_json 1.0.157 / serde_derive 1.0.230 / chrono 0.4.45
// texts from a Rust build of the same types), run through the core layer: `fromStr` = `serde_json::from_str`.

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { datetime, deserializeJson, fromStr, parseDateTime, SerdeError, serde, string, u8 } from "./index.ts";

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
  test("a struct reads from a map or a list, with serde_derive's errors", () => {
    const Side = serde(z.object({ version: string(), dir: string() }), { name: "Side" });
    const Requester = serde(z.object({ kind: string(), person: string().nullish() }), { name: "Requester" });
    expect(fromStr(Side, '{"dir":"/d","x":[1,{"a":null}],"version":"1"}')).toEqual({ version: "1", dir: "/d" });
    expect(fromStr(Side, '["1","/d"]')).toEqual({ version: "1", dir: "/d" });
    expect(fromStr(Requester, '{"kind":"user"}')).toEqual({ kind: "user" });
    expect(failure(() => fromStr(Requester, "[]"))).toBe("invalid length 0, expected struct Requester with 2 elements at line 1 column 2");
    expect(failure(() => fromStr(Side, '["1"]'))).toBe("invalid length 1, expected struct Side with 2 elements at line 1 column 5");
    expect(failure(() => fromStr(Side, '["1","/d","x"]'))).toBe("trailing characters at line 1 column 11");
    expect(failure(() => fromStr(Side, '{"version":"1"}'))).toBe("missing field `dir` at line 1 column 15");
    expect(failure(() => fromStr(Side, '{"version":"1","version":"2"}'))).toBe("duplicate field `version` at line 1 column 24");
    expect(failure(() => fromStr(Side, '"/srv"'))).toBe('invalid type: string "/srv", expected struct Side at line 1 column 6');
    expect(failure(() => fromStr(Side, '{"version":1.0e3,"dir":""}'))).toBe(
      "invalid type: floating point `1000.0`, expected a string at line 1 column 16",
    );
    expect(failure(() => fromStr(z.array(u8()), "[256]"))).toBe("invalid value: integer `256`, expected u8 at line 1 column 4");
  });

  test("a unit enum reads as a string or a one-key map", () => {
    const Outcome = serde(z.enum(["done", "rolled_back", "failed"]), { name: "Outcome" });
    expect(fromStr(Outcome, '"done"')).toBe("done");
    expect(fromStr(Outcome, '{"failed" : null }')).toBe("failed");
    expect(failure(() => fromStr(Outcome, '"won"'))).toBe(
      "unknown variant `won`, expected one of `done`, `rolled_back`, `failed` at line 1 column 5",
    );
    expect(failure(() => fromStr(Outcome, "3"))).toBe("expected value at line 1 column 1");
    expect(failure(() => fromStr(Outcome, ""))).toBe("EOF while parsing a value at line 1 column 0");
    expect(failure(() => fromStr(Outcome, '{"done":1}'))).toBe("invalid type: integer `1`, expected unit at line 1 column 9");
    expect(failure(() => fromStr(Outcome, '{"done":null'))).toBe("EOF while parsing an object at line 1 column 12");
    expect(failure(() => fromStr(Outcome, '{"done":null,}'))).toBe("expected value at line 1 column 12");
    expect(failure(() => fromStr(Outcome, "{}"))).toBe("expected value at line 1 column 2");
    expect(failure(() => fromStr(serde(z.enum(["a", "b"]), { name: "AB" }), '{"x":null}'))).toBe(
      "unknown variant `x`, expected `a` or `b` at line 1 column 4",
    );
    const none = serde(z.enum(["a"]), { name: "One" });
    expect(failure(() => fromStr(none, '"x"'))).toBe("unknown variant `x`, expected `a` at line 1 column 3");
  });

  test("strings from bytes are checked for UTF-8 where serde_json checks them", () => {
    const S = serde(z.object({ a: string() }), { name: "S" });
    const bytes = (b: number[]) => deserializeJson(Uint8Array.from(b), S, { paths: false });
    expect(failure(() => bytes([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0x61, 0xff, 0x22, 0x7d]))).toBe(
      "invalid unicode code point at line 1 column 8",
    );
    // An ignored value is not checked.
    expect(bytes([...Buffer.from('{"x":"'), 0xff, ...Buffer.from('","a":"b"}')])).toEqual({ a: "b" });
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
    for (const [text, error] of errors) {
      expect(failure(() => fromStr(datetime(), JSON.stringify(text)))).toBe(
        `${error} at line 1 column ${Buffer.byteLength(JSON.stringify(text))}`,
      );
    }
    expect(failure(() => fromStr(datetime(), "1"))).toBe(
      "invalid type: integer `1`, expected an RFC 3339 formatted date and time string at line 1 column 1",
    );
  });
});
