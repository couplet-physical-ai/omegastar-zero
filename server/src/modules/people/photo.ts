//! Profile photos: upload checks, the generated initials avatar and its ETag.

import { OmzError } from "../../core/index.ts";

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

export function validatePhoto(contentType: string, bytes: Uint8Array): void {
  if (contentType !== "image/png" && contentType !== "image/jpeg" && contentType !== "image/webp") {
    throw OmzError.field("invalid_photo_type", "file", "Choose a PNG, JPEG or WebP image");
  }
  if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) {
    throw OmzError.field("invalid_photo_size", "file", "Choose an image of at most 5 MB");
  }
}

/// A 128 px SVG with up to two initials of `name`, or `?`.
export function initialsSvg(name: string): Uint8Array {
  const initials = name
    .split(/\s+/)
    .filter((part) => part !== "")
    .map((part) => String.fromCodePoint(part.codePointAt(0) ?? 0))
    .slice(0, 2)
    .map((ch) => ch.toUpperCase())
    .join("");
  const text = initials.length === 0 ? "?" : initials;
  const escaped = escapeXml(text);
  return new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" fill="#e5e7eb"/><text x="64" y="68" dominant-baseline="middle" text-anchor="middle" font-family="sans-serif" font-size="48" fill="#374151">${escaped}</text></svg>`,
  );
}

/// The quoted ETag of a photo version: `"<id>-<version>"`.
export function etag(id: string, version: number): string {
  return `"${id}-${version}"`;
}

export function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
