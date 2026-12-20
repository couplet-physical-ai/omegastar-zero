import { describe, expect, test } from "bun:test";

import rows from "./testdata/uuid-rows.json" with { type: "json" };
import { describeUuidError, parseUuid, uuidErrorText } from "./uuid.ts";

/// Ground truth from uuid 1.29.3 (`Uuid::parse_str`): [input, the uuid it reads as, or `null` when refused].
/// A refusal gives the library's text (`could not parse UUID string`).
const TABLE: [string, string | null][] = [
  ["", null],
  ["x", null],
  ["123123-123-123123", null],
  ["abc", null],
  ["{}", null],
  ["{0190c0de-0000-7000-8000-00000000000g}", null],
  ["urn:uuid:0190C0DE-0000-7000-8000-000000000001", "0190c0de-0000-7000-8000-000000000001"],
  ["URN:UUID:0190C0DE-0000-7000-8000-000000000001", "0190c0de-0000-7000-8000-000000000001"],
  ["0190c0de00007000800000000000000Z", null],
  ["0190c0de-0000-7000-8000-0000000000012", null],
  ["0190c0de-00007-000-8000-000000000001", null],
  ["h\u00e9llo-w\u00f6rld", null],
  ["0190c0de-0000-7000-8000-00000000000\u00e9", null],
  ["{0190c0de-0000-7000-8000-000000000001}", "0190c0de-0000-7000-8000-000000000001"],
  ["0190C0DE00007000800000000000000A", "0190c0de-0000-7000-8000-00000000000a"],
  ["urn:uuid:x", null],
  ["----", null],
  ["a-b-c-d-e", null],
  ["0190c0de-0000-7000-8000-000000000001-", null],
  ["0123456789012345678901234567890123456789012345", null],
  ["012345678901234567890123456789012345", null],
  ["0190c0de-0000-7000-8000-00000000000z", null],
  ["0190c0de00-00-7000-8000-000000000001", null],
  ["{0190c0de00-00-7000-8000-000000000001}", null],
  ["urn:uuid:0190c0de00-00-7000-8000-000000000001", null],
  ["{0190c0de-0000-7000-8000-0000000000012", null],
  ["0190c0de-0000-7000-8000-000000000001}", null],
  ["urn:uuid:0190c0de-0000-7000-8000-00000000000", null],
  ["{0190c0de-0000-7000-8000-00000000000}", null],
  ["trash", null],
  ["00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000"],
  ["0190c0de-0000-7000-8000-0000000000_1", null],
  ["\u00e9", null],
  ["0190c0de--0000-7000-8000-00000000001", null],
  ["0190c0de-0000-7000-8000-000000000001 ", null],
];

describe("parseUuid", () => {
  for (const [input, display] of TABLE) {
    test(JSON.stringify(input), () => {
      const parsed = parseUuid(input);
      if (display !== null) {
        expect(parsed).toBe(display);
        expect(uuidErrorText(input)).toBeUndefined();
      } else {
        expect(typeof parsed).toBe("object");
        expect(describeUuidError(parsed as Exclude<typeof parsed, string>)).toBe("could not parse UUID string");
        expect(uuidErrorText(input)).toBe("could not parse UUID string");
      }
    });
  }

  test("every uuid text of the core, docs, identity and module tables (uuid 1.29.3)", () => {
    for (const [input, uuid] of rows as [string, string | null][]) {
      const parsed = parseUuid(input);
      expect([input, typeof parsed === "string" ? parsed : null]).toEqual([input, uuid]);
    }
    expect(rows.length).toBe(82);
  });

  test("URN prefix in any case", () => {
    expect(parseUuid("URN:UUID:0190C0DE-0000-7000-8000-000000000001")).toBe("0190c0de-0000-7000-8000-000000000001");
    expect(parseUuid("Urn:Uuid:0190c0de-0000-7000-8000-000000000001")).toBe("0190c0de-0000-7000-8000-000000000001");
  });
});
