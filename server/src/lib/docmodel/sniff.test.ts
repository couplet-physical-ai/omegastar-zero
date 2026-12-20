import { describe, expect, test } from "bun:test";
import { ImageKind, MAX_SIDE, dimensions, mime, sniffKind } from "./sniff.ts";

type Size = [number, number] | undefined;
type Case = { bytes: Uint8Array; kind: ImageKind; mimeType: string; size: Size };
type Walk = { middle: Uint8Array; size: Size };

const encoder = new TextEncoder();
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const KINDS: readonly ImageKind[] = [
  ImageKind.Png,
  ImageKind.Jpeg,
  ImageKind.Gif,
  ImageKind.Webp,
  ImageKind.Avif,
  ImageKind.Ico,
  ImageKind.None,
];

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function ascii(s: string): Uint8Array {
  return encoder.encode(s);
}

function be16(n: number): Uint8Array {
  return Uint8Array.of((n >>> 8) & 0xff, n & 0xff);
}

function le16(n: number): Uint8Array {
  return Uint8Array.of(n & 0xff, (n >>> 8) & 0xff);
}

function be32(n: number): Uint8Array {
  const value = n >>> 0;
  return Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function le32(n: number): Uint8Array {
  const value = n >>> 0;
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function png1x1(): Uint8Array {
  return Uint8Array.from(atob(PNG_1X1), (c) => c.charCodeAt(0));
}

function png(width: number, height: number): Uint8Array {
  const result = png1x1();
  result.set(be32(width), 16);
  result.set(be32(height), 20);
  return result;
}

function sof0(width: number, height: number): Uint8Array {
  return concat(
    Uint8Array.of(0xff, 0xc0, 0x00, 0x11, 0x08),
    be16(height),
    be16(width),
    Uint8Array.of(3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9),
  );
}

function jpeg(width: number, height: number): Uint8Array {
  return concat(
    Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10),
    ascii("JFIF\0"),
    Uint8Array.of(1, 1, 0, 0, 1, 0, 1, 0, 0),
    Uint8Array.of(0xff, 0xc4, 0x00, 0x05, 0x00, 0x00, 0x00, 0xff, 0xff),
    sof0(width, height),
  );
}

function jpegWith(middle: Uint8Array): Uint8Array {
  return concat(Uint8Array.of(0xff, 0xd8), middle, sof0(7, 9));
}

function gif(width: number, height: number): Uint8Array {
  return concat(ascii("GIF89a"), le16(width), le16(height), Uint8Array.of(0, 0, 0, 0x3b));
}

function riff(fourcc: Uint8Array, body: Uint8Array): Uint8Array {
  return concat(ascii("RIFF"), le32(body.length + 12), ascii("WEBP"), fourcc, le32(body.length), body);
}

function le24(n: number): Uint8Array {
  const value = n >>> 0;
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff);
}

function webpX(width: number, height: number): Uint8Array {
  const body = concat(Uint8Array.of(0, 0, 0, 0), le24(width - 1), le24(height - 1));
  return riff(ascii("VP8X"), body);
}

function webpL(width: number, height: number): Uint8Array {
  const bits = ((width - 1) | ((height - 1) << 14)) >>> 0;
  return riff(ascii("VP8L"), concat(Uint8Array.of(0x2f), le32(bits)));
}

function webpLossy(width: number, height: number): Uint8Array {
  const body = concat(Uint8Array.of(0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a), le16(width), le16(height));
  return riff(ascii("VP8 "), body);
}

function avif(major: Uint8Array, compatible: readonly Uint8Array[], size: number): Uint8Array {
  return concat(be32(size), ascii("ftyp"), major, Uint8Array.of(0, 0, 0, 0), ...compatible);
}

function ico(width: number, height: number): Uint8Array {
  return concat(
    Uint8Array.of(0, 0, 1, 0, 1, 0, width, height, 0, 0, 1, 0, 32, 0),
    le32(40),
    le32(22),
  );
}

function cases(): Case[] {
  return [
    { bytes: png1x1(), kind: ImageKind.Png, mimeType: "image/png", size: [1, 1] },
    { bytes: png(20000, 3), kind: ImageKind.Png, mimeType: "image/png", size: [20000, 3] },
    { bytes: png(20001, 3), kind: ImageKind.Png, mimeType: "image/png", size: undefined },
    { bytes: png(0, 3), kind: ImageKind.Png, mimeType: "image/png", size: undefined },
    { bytes: png(3, 20001), kind: ImageKind.Png, mimeType: "image/png", size: undefined },
    { bytes: png(3, 0), kind: ImageKind.Png, mimeType: "image/png", size: undefined },
    // release notes: JPEG with fill bytes (0xFF padding) before a marker has no size (Rust: [3, 2]).
    { bytes: jpeg(3, 2), kind: ImageKind.Jpeg, mimeType: "image/jpeg", size: undefined },
    { bytes: jpeg(0, 2), kind: ImageKind.Jpeg, mimeType: "image/jpeg", size: undefined },
    { bytes: gif(5, 7), kind: ImageKind.Gif, mimeType: "image/gif", size: [5, 7] },
    { bytes: ascii("GIF87a"), kind: ImageKind.Gif, mimeType: "image/gif", size: undefined },
    { bytes: webpX(640, 480), kind: ImageKind.Webp, mimeType: "image/webp", size: [640, 480] },
    { bytes: webpX(20000, 20000), kind: ImageKind.Webp, mimeType: "image/webp", size: [20000, 20000] },
    { bytes: webpL(100, 50), kind: ImageKind.Webp, mimeType: "image/webp", size: [100, 50] },
    { bytes: webpLossy(33, 44), kind: ImageKind.Webp, mimeType: "image/webp", size: [33, 44] },
    { bytes: riff(ascii("VP8Z"), new Uint8Array(20)), kind: ImageKind.Webp, mimeType: "image/webp", size: undefined },
    // release notes: AVIF named only by a compatible brand (major brand not avif/avis) is not an image (Rust: Avif).
    { bytes: avif(ascii("mif1"), [ascii("mif1"), ascii("avif"), ascii("miaf")], 28), kind: ImageKind.None, mimeType: "application/octet-stream", size: undefined },
    { bytes: avif(ascii("avis"), [ascii("msf1")], 20), kind: ImageKind.Avif, mimeType: "image/avif", size: undefined },
    { bytes: avif(ascii("mif1"), [ascii("mif1"), ascii("avif")], 20), kind: ImageKind.None, mimeType: "application/octet-stream", size: undefined },
    // release notes: AVIF named only by a compatible brand (major brand not avif/avis) is not an image (Rust: Avif).
    { bytes: avif(ascii("mif1"), [ascii("avif")], 0), kind: ImageKind.None, mimeType: "application/octet-stream", size: undefined },
    { bytes: avif(ascii("avif"), [], 256), kind: ImageKind.Avif, mimeType: "image/avif", size: undefined },
    { bytes: ico(0, 32), kind: ImageKind.Ico, mimeType: "image/x-icon", size: [256, 32] },
    { bytes: ico(16, 0), kind: ImageKind.Ico, mimeType: "image/x-icon", size: [16, 256] },
    { bytes: ascii("<!doctype html><script>alert(1)</script>"), kind: ImageKind.None, mimeType: "application/octet-stream", size: undefined },
    { bytes: new Uint8Array(), kind: ImageKind.None, mimeType: "application/octet-stream", size: undefined },
  ];
}

function hex(s: Uint8Array): string {
  return Array.from(s, (b) => b.toString(16).padStart(2, "0")).join(" ");
}

function kindOracle(s: Uint8Array): ImageKind {
  const at = (i: number, magic: Uint8Array) => s.length >= i + magic.length && s.subarray(i, i + magic.length).every((b, j) => b === magic[j]);
  const brand = (i: number) => at(i, ascii("avif")) || at(i, ascii("avis"));
  const isAvif = at(4, ascii("ftyp")) && (() => {
    const size = (((s[0]! << 24) | (s[1]! << 16) | (s[2]! << 8) | s[3]!) >>> 0);
    const end = size === 0 || size >= s.length ? s.length : size;
    if (brand(8)) return true;
    for (let i = 16; i + 4 <= end; i += 4) if (brand(i)) return true;
    return false;
  })();
  if (at(0, Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))) return ImageKind.Png;
  if (at(0, Uint8Array.of(0xff, 0xd8, 0xff))) return ImageKind.Jpeg;
  if (at(0, ascii("GIF8")) && s.length >= 6 && (s[4] === 0x37 || s[4] === 0x39) && s[5] === 0x61) return ImageKind.Gif;
  if (at(0, ascii("RIFF")) && at(8, ascii("WEBP"))) return ImageKind.Webp;
  if (isAvif) return ImageKind.Avif;
  if (at(0, Uint8Array.of(0, 0, 1, 0))) return ImageKind.Ico;
  return ImageKind.None;
}

/**
 * What `sniffKind` answers: Rust's kind (`kindOracle`) where `file-type` agrees, and the release-notes classes where it
 * does not. Every class only turns an accepted kind into `None` (or AVIF into ICO); a refusal is never turned around.
 */
function sniffOracle(s: Uint8Array): ImageKind {
  const kind = kindOracle(s);
  const at = (i: number, magic: Uint8Array) => s.length >= i + magic.length && s.subarray(i, i + magic.length).every((b, j) => b === magic[j]);
  const brandAscii = ((s[8] ?? 0) & 0x60) !== 0;
  const ftyp = at(4, ascii("ftyp")) && brandAscii;
  switch (kind) {
    case ImageKind.Png: {
      // A PNG without a complete first chunk header is rejected.
      // The first chunk must be IHDR or CgBI, and its length cannot be negative.
      // IHDR must have length 13 (Rust: Png).
      if (s.length < 16) return ImageKind.None;
      const type = String.fromCharCode(...s.subarray(12, 16));
      const length = new DataView(s.buffer, s.byteOffset, s.length).getInt32(8);
      if (type !== "IHDR" && type !== "CgBI") return ImageKind.None;
      if (length < 0 || (type === "IHDR" && length !== 13)) return ImageKind.None;
      return kind;
    }
    case ImageKind.Jpeg:
      // release notes: JPEG-LS (FF D8 FF F7) is not an image (Rust: Jpeg).
      return s[3] === 0xf7 ? ImageKind.None : kind;
    case ImageKind.Avif:
      // release notes: an AVIF whose box size starts 00 00 01 BA (an MPEG pack header) is not an image (Rust: Avif).
      if (at(0, Uint8Array.of(0, 0, 1, 0xba))) return ImageKind.None;
      if (ftyp && (at(8, ascii("avif")) || at(8, ascii("avis")))) return kind;
      // A compatible brand alone does not identify AVIF.
      // Icon magic with a non-letter major brand yields ICO; otherwise the AVIF kind is rejected (Rust: Avif).
      return !brandAscii && at(0, Uint8Array.of(0, 0, 1, 0)) ? ImageKind.Ico : ImageKind.None;
    case ImageKind.Ico:
      // release notes: icon magic followed by an ISO-BMFF ftyp box is not an image (Rust: Ico).
      return ftyp ? ImageKind.None : kind;
    default:
      return kind;
  }
}

const ok = (size: Size) => size === undefined || (size[0] >= 1 && size[0] <= MAX_SIDE && size[1] >= 1 && size[1] <= MAX_SIDE);

describe("docmodel sniff", () => {
  test("sniffs_kinds_types_and_sizes", async () => {
    for (const { bytes, kind, mimeType, size } of cases()) {
      const got = await sniffKind(bytes);
      expect(got, hex(bytes.subarray(0, Math.min(bytes.length, 16)))).toBe(kind);
      expect(mime(got)).toBe(mimeType);
      expect(dimensions(bytes, got), kind).toEqual(size);
    }
    expect(dimensions(png1x1(), ImageKind.Avif)).toBeUndefined();
    expect(dimensions(png1x1(), ImageKind.None)).toBeUndefined();
  });

  test("jpeg_marker_walk", () => {
    const cut = jpeg(3, 2);
    cut[4] = 0x7f;
    expect(dimensions(cut, ImageKind.Jpeg), "a segment longer than the buffer ends the scan").toBeUndefined();
    const bad = jpeg(3, 2).slice(0, 30);
    expect(dimensions(bad, ImageKind.Jpeg), "a truncated SOF is no size").toBeUndefined();
    const walks: readonly Walk[] = [
      { middle: new Uint8Array(), size: [7, 9] },
      // release notes: standalone markers (TEM, RST0-7, SOI) before the frame header give no size (Rust: [7, 9]).
      { middle: Uint8Array.of(0xff, 0x01), size: undefined },
      { middle: Uint8Array.of(0xff, 0xd0), size: undefined },
      { middle: Uint8Array.of(0xff, 0xd7, 0xff, 0xd8), size: undefined },
      { middle: Uint8Array.of(0xff, 0xc8, 0x00, 0x02), size: [7, 9] },
      { middle: Uint8Array.of(0xff, 0xcc, 0x00, 0x03, 0x00), size: [7, 9] },
      // EOI or SOS before the frame header does not end the scan; a later SOF may provide the size (Rust: none).
      { middle: Uint8Array.of(0xff, 0xd9, 0x00, 0x02), size: [7, 9] },
      { middle: Uint8Array.of(0xff, 0xda, 0x00, 0x02), size: [7, 9] },
      { middle: Uint8Array.of(0x00), size: undefined },
    ];
    for (const { middle, size } of walks) expect(dimensions(jpegWith(middle), ImageKind.Jpeg), hex(middle)).toEqual(size);
    const sofs = Array.from({ length: 0x10 }, (_, i) => 0xc0 + i).filter((m) => ![0xc4, 0xc8, 0xcc].includes(m));
    for (const marker of sofs) {
      const bytes = jpegWith(new Uint8Array());
      bytes[3] = marker;
      // Only SOF0-SOF2 (baseline, extended, progressive) provide a size.
      // Lossless, hierarchical and arithmetic-coded frames have none (Rust: [7, 9]).
      const want: Size = marker <= 0xc2 ? [7, 9] : undefined;
      expect(dimensions(bytes, ImageKind.Jpeg), `SOF ${marker.toString(16)}`).toEqual(want);
    }
    expect(dimensions(Uint8Array.of(0xff, 0xd8, 0xff), ImageKind.Jpeg)).toBeUndefined();
    expect(dimensions(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00), ImageKind.Jpeg)).toBeUndefined();
  });

  test("ico_needs_a_whole_first_entry", () => {
    const bytes = ico(16, 16);
    expect(dimensions(bytes, ImageKind.Ico)).toEqual([16, 16]);
    expect(dimensions(bytes.subarray(0, 21), ImageKind.Ico)).toBeUndefined();
    const empty = bytes.slice();
    empty[4] = 0;
    expect(dimensions(empty, ImageKind.Ico), "an empty directory").toBeUndefined();
    const many = bytes.slice();
    many[5] = 1;
    // release notes: an icon whose directory counts more entries than the bytes hold has no size (Rust: the first
    // entry, [16, 16]).
    expect(dimensions(many, ImageKind.Ico)).toBeUndefined();
  });

  test("ico_reports_its_first_entry", () => {
    // A whole two-entry directory whose second entry (256x256) is the larger: the first entry is the size.
    const second = Uint8Array.of(0, 0, 0, 0, 1, 0, 32, 0, 40, 0, 0, 0, 38, 0, 0, 0);
    const bytes = concat(ico(16, 16), second);
    bytes[4] = 2;
    expect(dimensions(bytes, ImageKind.Ico)).toEqual([16, 16]);
  });

  test("every_prefix_is_safe", async () => {
    let seed = 0x9e3779b97f4a7c15n;
    const noise = new Uint8Array(512);
    for (let i = 0; i < noise.length; i++) {
      seed = BigInt.asUintN(64, seed * 6_364_136_223_846_793_005n + 1n);
      noise[i] = Number(seed >> 56n);
    }
    for (const sample of [...cases().map(({ bytes }) => bytes.slice()), noise]) {
      for (let n = 0; n <= sample.length; n++) {
        const prefix = sample.subarray(0, n);
        const kind = await sniffKind(prefix);
        expect(KINDS.includes(kind)).toBe(true);
        for (const candidate of KINDS) expect(ok(dimensions(prefix, candidate))).toBe(true);
      }
    }
  });

  test("every_magic_byte_decides_the_kind", async () => {
    for (const { bytes: sample } of cases()) {
      for (let at = 0; at < Math.min(sample.length, 24); at++) {
        for (let value = 0; value <= 0xff; value++) {
          const changed = sample.slice();
          changed[at] = value;
          const kind = await sniffKind(changed);
          expect(kind, hex(changed)).toBe(sniffOracle(changed));
          if (kindOracle(changed) === ImageKind.None) expect(kind, hex(changed)).toBe(ImageKind.None);
          const truncated = changed.subarray(0, at);
          const cut = await sniffKind(truncated);
          expect(cut, hex(truncated)).toBe(sniffOracle(truncated));
          if (kindOracle(truncated) === ImageKind.None) expect(cut, hex(truncated)).toBe(ImageKind.None);
        }
      }
    }
  }, 600_000);

  test("wrapped_or_short_magic_is_refused", async () => {
    // `file-type` alone accepts each of these; the bytes do not start with the kind's magic, so they are refused.
    const image = [cases()[0]!.bytes, jpeg(3, 2), gif(5, 7), webpX(640, 480), ico(16, 16), avif(ascii("avif"), [], 20)];
    const wrapped = image.flatMap((bytes) => [
      concat(Uint8Array.of(0xef, 0xbb, 0xbf), bytes),
      concat(ascii("ID3"), Uint8Array.of(4, 0, 0, 0, 0, 0, 0), bytes),
    ]);
    const short = [ascii("GIF"), ascii("GIF8"), ascii("GIF88a"), ascii("GIF89b"), ascii("GIFxx"), Uint8Array.of(0, 0, 1)];
    for (const bytes of [...wrapped, ...short]) {
      expect(kindOracle(bytes), hex(bytes.subarray(0, 16))).toBe(ImageKind.None);
      expect(await sniffKind(bytes), hex(bytes.subarray(0, 16))).toBe(ImageKind.None);
    }
  });
});
