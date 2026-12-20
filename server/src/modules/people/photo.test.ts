import { describe, expect, test } from "bun:test";

import { newId, OmzError } from "../../core/index.ts";
import { etag, initialsSvg, MAX_PHOTO_BYTES, validatePhoto } from "./photo.ts";

/// Whether `run` throws `Error::Invalid { code, fields }` with `fields` holding `field`.
function invalidWith(run: () => void, code: string, field: string): boolean {
  try {
    run();
    return false;
  } catch (error) {
    return (
      error instanceof OmzError && error.kind === "invalid" && error.code === code && field in (error.fields ?? {})
    );
  }
}

describe("photo", () => {
  test("accepts_supported_photo_types_within_the_size_limit", () => {
    expect(MAX_PHOTO_BYTES).toBe(5 * 1024 * 1024);
    for (const contentType of ["image/png", "image/jpeg", "image/webp"]) {
      expect(() => validatePhoto(contentType, new Uint8Array([1, 2, 3]))).not.toThrow();
    }
    expect(invalidWith(() => validatePhoto("image/gif", new Uint8Array([1])), "invalid_photo_type", "file")).toBe(
      true,
    );
    expect(invalidWith(() => validatePhoto("image/png", new Uint8Array()), "invalid_photo_size", "file")).toBe(true);
    const maxSize = new Uint8Array(MAX_PHOTO_BYTES);
    expect(() => validatePhoto("image/png", maxSize)).not.toThrow();
    const oversized = new Uint8Array(MAX_PHOTO_BYTES + 1);
    expect(invalidWith(() => validatePhoto("image/png", oversized), "invalid_photo_size", "file")).toBe(true);
  });

  test("generated_initials_escape_svg_text_and_etags_change_with_versions", () => {
    const svg = new TextDecoder("utf-8", { fatal: true }).decode(initialsSvg("<Ada Lovelace"));
    expect(svg).toContain("<svg");
    expect(svg).toContain("&lt;L");
    const emptyName = new TextDecoder("utf-8", { fatal: true }).decode(initialsSvg(""));
    expect(emptyName).toContain(">?</text>");
    const id = newId();
    expect(etag(id, 1)).toBe(`"${id}-1"`);
    expect(etag(id, 1)).not.toBe(etag(id, 2));
  });
});

// Byte-exact output (no Rust counterpart).
describe("photo parity", () => {
  test("initials_svg_is_byte_identical", () => {
    expect(new TextDecoder().decode(initialsSvg("ada  ßeta\u3000x"))).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" fill="#e5e7eb"/><text x="64" y="68" dominant-baseline="middle" text-anchor="middle" font-family="sans-serif" font-size="48" fill="#374151">ASS</text></svg>',
    );
    // EDGE: words split on JS `\s`, so U+FEFF separates words (Rust's `split_whitespace` kept it as an initial)
    // and U+0085 does not (Rust split on it).
    expect(new TextDecoder().decode(initialsSvg("\uFEFF"))).toContain(">?</text>");
    expect(new TextDecoder().decode(initialsSvg("a\u0085b"))).toContain(">A</text>");
  });
});
