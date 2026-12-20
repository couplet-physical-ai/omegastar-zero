import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { disposition } from "./serve.ts";

describe("serve", () => {
  test("dispositions quote safely and keep the utf8 name", () => {
    expect(disposition("a b.txt", "Attachment")).toBe("attachment; filename=\"a b.txt\"; filename*=UTF-8''a%20b.txt");
    expect(disposition('é"\\.png', "Inline")).toBe(
      "inline; filename=\"___.png\"; filename*=UTF-8''%C3%A9%22%5C.png",
    );
  });

  // Not a Rust test: the `filename*` encoding through URLSearchParams equals the old byte_serialize port.
  test("filename star encoding matches the old form_urlencoded port", () => {
    const name = fc.string({ unit: fc.constantFrom("a", "Z", "0", " ", "+", "%", "*", "-", ".", "_", "~", "!", "'", "(",
      ")", '"', "\\", "é", "😀", "漢", "\u0000", "\u007f", "\ud800", "/") });
    fc.assert(
      fc.property(name, (filename) => {
        const header = disposition(filename, "Attachment");
        const star = header.slice(header.indexOf("filename*=UTF-8''") + "filename*=UTF-8''".length);
        expect(star).toBe(oldByteSerialize(filename).replaceAll("+", "%20"));
      }),
      { numRuns: 20_000 },
    );
  });
});

// The form_urlencoded `byte_serialize` port this file used before (test oracle only).
function oldByteSerialize(text: string): string {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/^[A-Za-z0-9*\-._]$/.test(ch)) out += ch;
    else if (byte === 0x20) out += "+";
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
