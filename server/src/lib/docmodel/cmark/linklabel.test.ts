// Ported from the `#[cfg(test)] mod test` of pulldown-cmark 0.13.6 linklabel.rs.
import { describe, expect, test } from "bun:test";
import { scanLinkLabelRest } from "./linklabel.ts";

const enc = (s: string) => new TextEncoder().encode(s);

describe("linklabel", () => {
  test("whitespace_normalization", () => {
    const input = "«\t\tBlurry Eyes\t\t»][blurry_eyes]";
    const expectedOutput = "« Blurry Eyes »"; // regular spaces!

    const r = scanLinkLabelRest(enc(input), () => undefined, false);
    expect(r).toBeDefined();
    if (r === undefined) return;
    const [_bytes, normalizedLabel] = r;
    expect(normalizedLabel).toBe(expectedOutput);
  });

  test("return_carriage_linefeed_ok", () => {
    const input = "hello\r\nworld\r\n]";
    expect(scanLinkLabelRest(enc(input), () => 0, false)).toBeDefined();
  });
});
