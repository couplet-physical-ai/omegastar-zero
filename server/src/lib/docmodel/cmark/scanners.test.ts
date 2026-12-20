// pulldown-cmark 0.13.6 (MIT), ported: the `#[cfg(test)] mod test` of scanners.rs.
import { describe, expect, test } from "bun:test";
import { utf8 } from "../rs.ts";
import { scanEmail, scanListitem } from "./scanners.ts";

describe("scanners", () => {
  test("overflow_list", () => {
    expect(scanListitem(utf8("4444444444444444444444444444444444444444444444444444444444!"))).toBeUndefined();
  });

  test("overflow_by_addition", () => {
    expect(scanListitem(utf8("1844674407370955161615!"))).toBeUndefined();
  });

  test("good_emails", () => {
    const EMAILS = [
      "<a@b.c>",
      "<a@b>",
      "<a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-@example.com>",
      "<a@sixty-three-letters-in-this-identifier-----------------------63>",
    ];
    for (const email of EMAILS) {
      expect(scanEmail(utf8(email), 1)).toBeDefined();
    }
  });

  test("bad_emails", () => {
    const EMAILS = [
      "<@b.c>",
      "<foo@-example.com>",
      "<foo@example-.com>",
      "<a@notrailingperiod.>",
      "<a(noparens)@example.com>",
      '<"noquotes"@example.com>',
      "<a@sixty-four-letters-in-this-identifier-------------------------64>",
    ];
    for (const email of EMAILS) {
      expect(scanEmail(utf8(email), 1)).toBeUndefined();
    }
  });
});
