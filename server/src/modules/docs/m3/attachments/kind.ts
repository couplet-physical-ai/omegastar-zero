/**
 * What an upload is: its served type, its natural pixel size and a safe display filename.
 * Sniffed images win over any declared type, and types a browser could render or run are refused.
 */
import { sniff } from "../../../../lib/docmodel/index.ts";

export const OCTETS = "application/octet-stream";
const MAX_FILENAME_CHARS = 255;
const MAX_TYPE_CHARS = 127;
const DEFAULT_NAME = "file";
const I32_MAX = 2_147_483_647;

/** The stored type and size of an upload. */
export interface Typed {
  mime: string;
  width: number | null;
  height: number | null;
}

/** `i32::try_from(u32)`. */
function pixels(value: number): number | null {
  return value <= I32_MAX ? value : null;
}

/**
 * Rust `classify`: image bytes are their sniffed type whatever was declared; anything else keeps a harmless declared
 * type. Async because the sniff is (`sniff.sniffKind`).
 */
export async function classifyBytes(bytes: Uint8Array, declared: string | null): Promise<Typed> {
  const kind = await sniff.sniffKind(bytes);
  if (kind === sniff.ImageKind.None) {
    return { mime: declaredType(declared), width: null, height: null };
  }
  const size: readonly [number, number] | undefined = sniff.dimensions(bytes, kind) ?? undefined;
  return {
    mime: sniff.mime(kind),
    width: size === undefined ? null : pixels(size[0]),
    height: size === undefined ? null : pixels(size[1]),
  };
}

/** The declared `type/subtype` (lower-cased, parameters dropped), or octet-stream when absent, malformed or active. */
export function declaredType(declared: string | null): string {
  if (declared === null) {
    return OCTETS;
  }
  const media = (declared.split(";")[0] ?? "").trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  if (isMediaType(media) && !isActive(media)) {
    return media;
  }
  return OCTETS;
}

function isMediaType(value: string): boolean {
  if (Buffer.byteLength(value, "utf8") > MAX_TYPE_CHARS) {
    return false;
  }
  const slash = value.indexOf("/");
  if (slash === -1) {
    return false;
  }
  return isToken(value.slice(0, slash)) && isToken(value.slice(slash + 1));
}

function isToken(value: string): boolean {
  return value.length > 0 && /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(value);
}

/** Types a browser could draw or run: images (only sniffed bytes may claim one), HTML, XML/SVG and scripts. */
function isActive(value: string): boolean {
  const slash = value.indexOf("/");
  const [kind, sub] = slash === -1 ? [value, ""] : [value.slice(0, slash), value.slice(slash + 1)];
  return (
    kind === "image" ||
    sub.includes("html") ||
    sub === "xml" ||
    sub.endsWith("+xml") ||
    sub.includes("javascript") ||
    sub.includes("ecmascript")
  );
}

/** A display name: the last path segment, control characters dropped, trimmed, at most 255 characters. */
export function filename(raw: string | null): string {
  const segments = (raw ?? "").split(/[/\\]/);
  const base = segments[segments.length - 1] ?? "";
  const clean = [...base].filter((ch) => !/^\p{Cc}$/u.test(ch)).join("");
  const name = [...clean.trim()].slice(0, MAX_FILENAME_CHARS).join("").trimEnd();
  if (name === "" || name === "." || name === "..") {
    return DEFAULT_NAME;
  }
  return name;
}

/** Served inline: raster images only (never SVG, which can run script). */
export function inline(mime: string): boolean {
  return mime === "image/png" || mime === "image/jpeg" || mime === "image/gif" || mime === "image/webp";
}
