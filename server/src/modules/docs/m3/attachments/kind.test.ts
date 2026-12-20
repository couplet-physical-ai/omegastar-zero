import { describe, expect, test } from "bun:test";

import { classifyBytes, declaredType, filename, inline, OCTETS } from "./kind.ts";

const PNG_1X2 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 2, 8, 6,
  0, 0, 0, 0, 0, 0, 0,
]);
const bytes = (text: string) => new TextEncoder().encode(text);

describe("kind", () => {
  test("sniffed images win and active types are refused", async () => {
    expect(await classifyBytes(PNG_1X2, "text/html")).toEqual({ mime: "image/png", width: 1, height: 2 });
    expect((await classifyBytes(bytes("<svg/>"), "image/svg+xml")).mime).toBe(OCTETS);
    expect((await classifyBytes(bytes("hi"), "Text/Plain; charset=utf-8")).mime).toBe("text/plain");
    for (const active of [
      "text/html",
      "application/xhtml+xml",
      "text/xml",
      "application/xml",
      "text/javascript",
      "application/ecmascript",
      "image/png",
    ]) {
      expect(declaredType(active)).toBe(OCTETS);
    }
    for (const bad of ["", "text", "text/", "/x", "te xt/plain", `a/${"b".repeat(126)}`]) {
      expect(declaredType(bad)).toBe(OCTETS);
    }
    expect(declaredType(`a/${"b".repeat(125)}`)).toBe(`a/${"b".repeat(125)}`);
    expect(declaredType("application/pdf")).toBe("application/pdf");
    expect(declaredType(null)).toBe(OCTETS);
  });

  test("filenames are the last clean segment", () => {
    expect(filename("../private.txt")).toBe("private.txt");
    expect(filename("C:\\x\\report.pdf")).toBe("report.pdf");
    expect(filename(" a\u0007b.txt ")).toBe("ab.txt");
    for (const empty of [null, "", "dir/", "..", ".", " "]) {
      expect(filename(empty)).toBe("file");
    }
    const long = `${"é".repeat(300)}.txt`;
    expect([...filename(long)].length).toBe(255);
    expect(filename(`${"a".repeat(254)} x`)).toBe("a".repeat(254));
  });

  test("only raster images are inline", () => {
    for (const yes of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      expect(inline(yes)).toBe(true);
    }
    for (const no of ["image/svg+xml", "text/plain", OCTETS]) {
      expect(inline(no)).toBe(false);
    }
  });
});
