/**
 * Image sniffing reads attachment and link-preview kind, MIME type and natural pixel dimensions from bytes alone.
 * It ignores declared types. The kind comes from the leading magic bytes.
 * The size comes from each format's header, bounded by `MAX_SIDE`.
 */
/** What the bytes are, judged only by their leading magic. */
export type ImageKind = "Png" | "Jpeg" | "Gif" | "Webp" | "Avif" | "Ico" | "None";
export const ImageKind = {
  /** PNG. */
  Png: "Png",
  /** JPEG. */
  Jpeg: "Jpeg",
  /** GIF, 87a or 89a. */
  Gif: "Gif",
  /** WebP. */
  Webp: "Webp",
  /** AVIF or an AVIF sequence. */
  Avif: "Avif",
  /** A Windows icon. */
  Ico: "Ico",
  /** Not an image. */
  None: "None",
} as const satisfies Record<string, ImageKind>;

/** The largest side `dimensions` reports. A bigger or zero side is no size at all. */
export const MAX_SIDE = 20000;

/** `s[i..]` starts with `magic` (a string of byte values). */
function at(s: Uint8Array, i: number, magic: string): boolean {
  if (s.length < i + magic.length) return false;
  for (let j = 0; j < magic.length; j++) if (s[i + j] !== magic.charCodeAt(j)) return false;
  return true;
}

/** `n` bytes from `s[i]`, or `undefined` when the buffer ends first. */
function array(s: Uint8Array, i: number, n: number): number[] | undefined {
  if (i < 0 || s.length < i + n) return undefined;
  return Array.from(s.subarray(i, i + n));
}

function be16(s: Uint8Array, i: number): number | undefined {
  const b = array(s, i, 2);
  return b ? (b[0]! << 8) | b[1]! : undefined;
}

function be32(s: Uint8Array, i: number): number | undefined {
  const b = array(s, i, 4);
  return b ? ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0 : undefined;
}

function le16(s: Uint8Array, i: number): number | undefined {
  const b = array(s, i, 2);
  return b ? b[0]! | (b[1]! << 8) : undefined;
}

function le24(s: Uint8Array, i: number): number | undefined {
  const b = array(s, i, 3);
  return b ? b[0]! | (b[1]! << 8) | (b[2]! << 16) : undefined;
}

function le32(s: Uint8Array, i: number): number | undefined {
  const b = array(s, i, 4);
  return b ? (b[0]! | (b[1]! << 8) | (b[2]! << 16) | (b[3]! << 24)) >>> 0 : undefined;
}

/** The brand `avif` or `avis` at `i`. */
function brand(s: Uint8Array, i: number): boolean {
  return at(s, i, "avif") || at(s, i, "avis");
}

/**
 * An ISO-BMFF `ftyp` box at offset 4 whose major brand (offset 8) or a compatible brand is `avif` or `avis`.
 * Compatible brands are the 4-byte words from offset 16 to the end of the box.
 * A stored size of 0 runs to the end of the buffer.
 */
function avif(s: Uint8Array): boolean {
  if (!at(s, 4, "ftyp")) return false;
  const size = be32(s, 0) ?? 0;
  const end = size === 0 ? s.length : Math.min(size, s.length);
  if (brand(s, 8)) return true;
  for (let i = 16; i + 4 <= end; i += 4) if (brand(s, i)) return true;
  return false;
}

// KEEP(H2 v0.2.5 answers; H3 security): this magic check alone decides the kind, as v0.2.5 did.
// file-type 22.4.0 accepts 1,835 inputs that v0.2.5 refused.
// It refuses or renames 23,626 that v0.2.5 accepted.
// Those include compatible-brand AVIF, JPEG-LS, icon magic before an `ftyp` box and an odd PNG IHDR.
// Evidence: /data/omz/v03/scratch/sniff-lib/runs/run-ft.out and sniff.test.ts.
/**
 * The kind the bytes' magic names, checked in this order:
 * PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`, then `GIF87a` or `GIF89a`.
 * WebP is `RIFF`, four size bytes, then `WEBP`. AVIF is an `ftyp` brand (see `avif`).
 * ICO is `00 00 01 00`.
 * Only AVIF can overlap another kind's magic. It loses to JPEG and WebP.
 * An icon magic that is also an AVIF `ftyp` box (256 bytes long) is AVIF.
 */
function imageKind(s: Uint8Array): ImageKind {
  if (at(s, 0, "\x89PNG\r\n\x1a\n")) return ImageKind.Png;
  if (at(s, 0, "\xff\xd8\xff")) return ImageKind.Jpeg;
  if (at(s, 0, "GIF87a") || at(s, 0, "GIF89a")) return ImageKind.Gif;
  if (at(s, 0, "RIFF") && at(s, 8, "WEBP")) return ImageKind.Webp;
  if (avif(s)) return ImageKind.Avif;
  if (at(s, 0, "\0\0\x01\0")) return ImageKind.Ico;
  return ImageKind.None;
}

/**
 * The kind the bytes are, from their leading magic (see `imageKind`).
 * The answer never waits on anything; the function stays async so callers keep one signature.
 */
export async function sniffKind(s: Uint8Array): Promise<ImageKind> {
  return imageKind(s);
}

/** The served type of a kind. Anything that is not an image is an opaque download. */
export function mime(kind: ImageKind): string {
  switch (kind) {
    case ImageKind.Png:
      return "image/png";
    case ImageKind.Jpeg:
      return "image/jpeg";
    case ImageKind.Gif:
      return "image/gif";
    case ImageKind.Webp:
      return "image/webp";
    case ImageKind.Avif:
      return "image/avif";
    case ImageKind.Ico:
      return "image/x-icon";
    case ImageKind.None:
      return "application/octet-stream";
  }
}

/** A size `dimensions` may report: both sides in `1..=MAX_SIDE`. */
function sized(w: number | undefined, h: number | undefined): [number, number] | undefined {
  if (w === undefined || h === undefined) return undefined;
  return w >= 1 && w <= MAX_SIDE && h >= 1 && h <= MAX_SIDE ? [w, h] : undefined;
}

/** PNG: width and height of the IHDR chunk that must follow the signature. */
function pngSize(s: Uint8Array): [number, number] | undefined {
  return at(s, 12, "IHDR") ? sized(be32(s, 16), be32(s, 20)) : undefined;
}

/** GIF: the logical screen size. */
function gifSize(s: Uint8Array): [number, number] | undefined {
  return sized(le16(s, 6), le16(s, 8));
}

/** Lossy key frame: 3-byte frame tag, start code `9D 01 2A`, then 14-bit width and height. */
function vp8Size(s: Uint8Array): [number, number] | undefined {
  if (!at(s, 23, "\x9d\x01\x2a")) return undefined;
  const width = le16(s, 26);
  const height = le16(s, 28);
  return width === undefined || height === undefined ? undefined : sized(width & 0x3fff, height & 0x3fff);
}

/** Lossless: signature `2F`, then width - 1 and height - 1 as two 14-bit fields. */
function vp8lSize(s: Uint8Array): [number, number] | undefined {
  if (s[20] !== 0x2f) return undefined;
  const bits = le32(s, 21);
  return bits === undefined ? undefined : sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
}

/** WebP: the first chunk is `VP8 ` (lossy), `VP8L` (lossless) or `VP8X` (extended canvas). */
function webpSize(s: Uint8Array): [number, number] | undefined {
  if (at(s, 12, "VP8 ")) return vp8Size(s);
  if (at(s, 12, "VP8L")) return vp8lSize(s);
  if (!at(s, 12, "VP8X")) return undefined;
  const width = le24(s, 24);
  const height = le24(s, 27);
  return width === undefined || height === undefined ? undefined : sized(width + 1, height + 1);
}

/** An icon side: a stored 0 means 256. */
function icoSide(b: number): number {
  return b === 0 ? 256 : b;
}

/**
 * ICO: the first entry of a non-empty directory.
 * The entry count is not checked against the bytes; the first whole entry is enough.
 */
function icoSize(s: Uint8Array): [number, number] | undefined {
  if (s.length < 22 || le16(s, 4) === 0) return undefined;
  return sized(icoSide(s[6]!), icoSide(s[7]!));
}

/** SOF0 to SOF15 carry the frame size. `C4` (DHT), `C8` (JPG) and `CC` (DAC) share the range but do not. */
function sof(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** Markers with no length field: TEM, RST0 to RST7 and SOI. */
function standalone(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);
}

/** A SOF segment at marker `j`: length (2), precision (1), height (2), width (2). */
function sofSize(s: Uint8Array, j: number): [number, number] | undefined {
  return sized(be16(s, j + 6), be16(s, j + 4));
}

/** What one JPEG marker says: its size, the end of the scan, or where the next marker starts. */
type Step = { kind: "Done"; size: [number, number] | undefined } | { kind: "Next"; index: number };

function jpegStep(s: Uint8Array, j: number): Step {
  const marker = s[j];
  if (marker === undefined) return { kind: "Done", size: undefined };
  if (sof(marker)) return { kind: "Done", size: sofSize(s, j) };
  if (marker === 0xd9 || marker === 0xda) return { kind: "Done", size: undefined };
  if (standalone(marker)) return { kind: "Next", index: j + 1 };
  const length = be16(s, j + 1);
  return length === undefined ? { kind: "Done", size: undefined } : { kind: "Next", index: j + 1 + length };
}

/**
 * JPEG: walks the marker segments after SOI until the first SOF, never past the buffer.
 * EOI or SOS before any SOF ends the walk with no size.
 * Every step moves forward, so the walk takes at most one step per byte.
 */
function jpegSize(s: Uint8Array): [number, number] | undefined {
  let i = 2;
  for (let step = 0; step < s.length; step++) {
    if (s[i] !== 0xff) return undefined;
    let fill = 0;
    while (s[i + 1 + fill] === 0xff) fill++;
    const result = jpegStep(s, i + 1 + fill);
    if (result.kind === "Done") return result.size;
    i = result.index;
  }
  return undefined;
}

/**
 * The natural pixel size of `kind` read from the bytes: both sides in `1..=MAX_SIDE`, else `undefined`.
 * A size is absent when the header is missing, truncated or out of range. An icon reports its first directory entry.
 */
export function dimensions(s: Uint8Array, kind: ImageKind): [number, number] | undefined {
  switch (kind) {
    case ImageKind.Png:
      return pngSize(s);
    case ImageKind.Jpeg:
      return jpegSize(s);
    case ImageKind.Gif:
      return gifSize(s);
    case ImageKind.Webp:
      return webpSize(s);
    case ImageKind.Ico:
      return icoSize(s);
    case ImageKind.Avif:
    case ImageKind.None:
      return undefined;
  }
}
