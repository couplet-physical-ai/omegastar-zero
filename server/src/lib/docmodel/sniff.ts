/**
 * Image sniffing reads attachment and link-preview kind, MIME type and natural pixel dimensions from bytes alone.
 * It ignores declared types. `file-type` supplies accepted kinds only when their magic starts the bytes.
 * `image-size` supplies dimensions, bounded by `MAX_SIDE`.
 */
import { fileTypeFromBuffer } from "file-type";
import { imageSize } from "image-size";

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

/**
 * An ISO-BMFF `ftyp` box starts at offset 4; its major brand is at offset 8.
 * From offset 16, compatible brands are 4-byte words through the end of the box.
 * A stored size of 0 means the box extends to the buffer end. Either brand location must contain `avif` or `avis`.
 */
function avif(s: Uint8Array): boolean {
  if (!at(s, 4, "ftyp")) return false;
  const size = ((s[0]! << 24) | (s[1]! << 16) | (s[2]! << 8) | s[3]!) >>> 0;
  const end = size === 0 ? s.length : Math.min(size, s.length);
  const brand = (i: number) => at(s, i, "avif") || at(s, i, "avis");
  if (brand(8)) return true;
  for (let i = 16; i + 4 <= end; i += 4) if (brand(i)) return true;
  return false;
}

// KEEP(H3 security): file-type alone accepts 1,835 inputs that v0.2.5 refused, so this magic check stays as a gate.
// Evidence: /data/omz/v03/scratch/sniff-lib/runs/run-ft.out and sniff.test.ts.
/**
 * Accepted magic starts: PNG `89 50 4E 47 0D 0A 1A 0A` and JPEG `FF D8 FF`.
 * GIF starts with `GIF87a` or `GIF89a`; ICO starts with `00 00 01 00`.
 * WebP requires `RIFF`, four size bytes and `WEBP`. AVIF requires an `ftyp` brand.
 *
 * Some `file-type` detections are refused here. It skips a leading UTF-8 BOM or ID3 tag before checking later bytes.
 * Its zero-padded buffer can make `00 00 01` look like an icon and `GIF` look like a GIF.
 * It also accepts any `GIF` prefix. Requiring the full magic at offset 0 rejects those inputs.
 */
function startsAs(kind: ImageKind, s: Uint8Array): boolean {
  switch (kind) {
    case ImageKind.Png:
      return at(s, 0, "\x89PNG\r\n\x1a\n");
    case ImageKind.Jpeg:
      return at(s, 0, "\xff\xd8\xff");
    case ImageKind.Gif:
      return at(s, 0, "GIF87a") || at(s, 0, "GIF89a");
    case ImageKind.Webp:
      return at(s, 0, "RIFF") && at(s, 8, "WEBP");
    case ImageKind.Avif:
      return avif(s);
    case ImageKind.Ico:
      return at(s, 0, "\0\0\x01\0");
    case ImageKind.None:
      return true;
  }
}

/** The `file-type` extensions this library accepts, and the kind each one is. Every other type is `None`. */
const ACCEPTED: ReadonlyMap<string, ImageKind> = new Map<string, ImageKind>([
  ["png", ImageKind.Png],
  ["apng", ImageKind.Png],
  ["jpg", ImageKind.Jpeg],
  ["gif", ImageKind.Gif],
  ["webp", ImageKind.Webp],
  ["avif", ImageKind.Avif],
  ["ico", ImageKind.Ico],
]);

/**
 * The kind the bytes are: what `file-type` detects, when it is an accepted image kind whose magic starts the bytes
 * (see `startsAs`), else `None`.
 */
export async function sniffKind(s: Uint8Array): Promise<ImageKind> {
  let found: Awaited<ReturnType<typeof fileTypeFromBuffer>>;
  try {
    found = await fileTypeFromBuffer(s);
  } catch {
    return ImageKind.None;
  }
  const kind = (found && ACCEPTED.get(found.ext)) ?? ImageKind.None;
  return startsAs(kind, s) ? kind : ImageKind.None;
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

/** The `image-size` type that must agree with each kind that has a size reader. AVIF and None have none. */
const SIZED_AS: Partial<Record<ImageKind, string>> = {
  Png: "png",
  Jpeg: "jpg",
  Gif: "gif",
  Webp: "webp",
  Ico: "ico",
};

/**
 * The natural pixel size of `kind` read from the bytes: both sides in `1..=MAX_SIDE`, else `undefined` (absent,
 * truncated, unreadable, read as another format, or out of range). An icon reports its first directory entry.
 */
export function dimensions(s: Uint8Array, kind: ImageKind): [number, number] | undefined {
  const want = SIZED_AS[kind];
  if (want === undefined) return undefined;
  let read: ReturnType<typeof imageSize>;
  try {
    read = imageSize(s);
  } catch {
    return undefined;
  }
  if (read.type !== want) return undefined;
  const { width, height } = read.images?.[0] ?? read;
  return width >= 1 && width <= MAX_SIDE && height >= 1 && height <= MAX_SIDE ? [width, height] : undefined;
}
