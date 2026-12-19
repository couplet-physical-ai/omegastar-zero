import { describe, expect, test } from "bun:test";

import { describeUuidError, parseUuid, uuidErrorText } from "./uuid.ts";

/// Ground truth from uuid 1.29.3 (`Uuid::parse_str`): [input, ok, Display of the uuid or of the error].
const TABLE: [string, boolean, string][] = [
  ["", false, "invalid length: found 0"],
  ["x", false, "invalid character: found `x` at 0"],
  ["123123-123-123123", false, "invalid group count: expected 5, found 3"],
  ["abc", false, "invalid length: found 3"],
  ["{}", false, "invalid group count: expected 5, found 1"],
  ["{0190c0de-0000-7000-8000-00000000000g}", false, "invalid character: found `g` at 35"],
  ["urn:uuid:0190C0DE-0000-7000-8000-000000000001", true, "0190c0de-0000-7000-8000-000000000001"],
  ["URN:UUID:0190C0DE-0000-7000-8000-000000000001", true, "0190c0de-0000-7000-8000-000000000001"],
  ["0190c0de00007000800000000000000Z", false, "invalid character: found `Z` at 31"],
  ["0190c0de-0000-7000-8000-0000000000012", false, "invalid group length in group 4: expected 12, found 13"],
  ["0190c0de-00007-000-8000-000000000001", false, "invalid group length in group 1: expected 4, found 5"],
  ["h\u00e9llo-w\u00f6rld", false, "invalid character: found `h` at 0"],
  ["0190c0de-0000-7000-8000-00000000000\u00e9", false, "invalid character: found `\u00e9` at 35"],
  ["{0190c0de-0000-7000-8000-000000000001}", true, "0190c0de-0000-7000-8000-000000000001"],
  ["0190C0DE00007000800000000000000A", true, "0190c0de-0000-7000-8000-00000000000a"],
  ["urn:uuid:x", false, "invalid character: found `x` at 9"],
  ["----", false, "invalid group length in group 0: expected 8, found 0"],
  ["a-b-c-d-e", false, "invalid group length in group 0: expected 8, found 1"],
  ["0190c0de-0000-7000-8000-000000000001-", false, "invalid group count: expected 5, found 6"],
  ["0123456789012345678901234567890123456789012345", false, "invalid length: found 46"],
  ["012345678901234567890123456789012345", false, "invalid group count: expected 5, found 1"],
  ["0190c0de-0000-7000-8000-00000000000z", false, "invalid character: found `z` at 35"],
  ["0190c0de00-00-7000-8000-000000000001", false, "invalid group length in group 0: expected 8, found 10"],
  ["{0190c0de00-00-7000-8000-000000000001}", false, "invalid group length in group 0: expected 8, found 10"],
  ["urn:uuid:0190c0de00-00-7000-8000-000000000001", false, "invalid group length in group 0: expected 8, found 10"],
  ["{0190c0de-0000-7000-8000-0000000000012", false, "invalid character: found `{` at 0"],
  ["0190c0de-0000-7000-8000-000000000001}", false, "invalid character: found `}` at 36"],
  ["urn:uuid:0190c0de-0000-7000-8000-00000000000", false, "invalid group length in group 4: expected 12, found 11"],
  ["{0190c0de-0000-7000-8000-00000000000}", false, "invalid group length in group 4: expected 12, found 11"],
  ["trash", false, "invalid character: found `t` at 0"],
  ["00000000-0000-0000-0000-000000000000", true, "00000000-0000-0000-0000-000000000000"],
  ["0190c0de-0000-7000-8000-0000000000_1", false, "invalid character: found `_` at 34"],
  ["\u00e9", false, "invalid character: found `\u00e9` at 0"],
  ["0190c0de--0000-7000-8000-00000000001", false, "invalid group count: expected 5, found 6"],
  ["0190c0de-0000-7000-8000-000000000001 ", false, "invalid character: found ` ` at 36"],
];

describe("parseUuid", () => {
  for (const [input, ok, display] of TABLE) {
    test(JSON.stringify(input), () => {
      const parsed = parseUuid(input);
      if (ok) {
        expect(parsed).toBe(display);
        expect(uuidErrorText(input)).toBeUndefined();
      } else {
        expect(typeof parsed).toBe("object");
        expect(describeUuidError(parsed as Exclude<typeof parsed, string>)).toBe(display);
      }
    });
  }

  test("URN prefix in any case", () => {
    expect(parseUuid("URN:UUID:0190C0DE-0000-7000-8000-000000000001")).toBe("0190c0de-0000-7000-8000-000000000001");
    expect(parseUuid("Urn:Uuid:0190c0de-0000-7000-8000-000000000001")).toBe("0190c0de-0000-7000-8000-000000000001");
  });
});
