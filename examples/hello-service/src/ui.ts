// The plugin UI files: read from a folder (ui/dist after `bun run build:ui`), or embedded in the single binary.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { UiFile } from "./app";

const TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  css: "text/css; charset=utf-8",
  map: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
};

export const typeOf = (path: string): string => TYPES[path.split(".").pop() ?? ""] ?? "application/octet-stream";

/** Every file under `dir`, by its path relative to `dir`; empty when `dir` is missing. */
export function readUi(dir: string): Map<string, UiFile> {
  const files = new Map<string, UiFile>();
  if (!existsSync(dir)) return files;
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.set(relative(dir, path), { body: readFileSync(path), type: typeOf(path) });
    }
  };
  walk(dir);
  return files;
}

/** Files embedded as base64, as `scripts/build.ts` writes them for the single binary. */
export function embeddedUi(encoded: Record<string, string>): Map<string, UiFile> {
  return new Map(Object.entries(encoded).map(([path, base64]) => [path, { body: Buffer.from(base64, "base64"), type: typeOf(path) }]));
}
