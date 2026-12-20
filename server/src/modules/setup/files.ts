//! The private files setup keeps and the random values it generates (port of `files.rs`).

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, format, parse } from "node:path";

import { SetupError } from "./error.ts";

/// Replaces `path` with `contents`, readable only by its owner. Readers never see a half-written file.
export function writePrivate(path: string, contents: Uint8Array | string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const { dir, name } = parse(path);
    const partial = format({ dir, name, ext: ".partial" });
    // `OpenOptions::new().write(true).create(true).truncate(true).mode(0o600)`.
    writeFileSync(partial, contents, { mode: 0o600 });
    renameSync(partial, path);
  } catch (source) {
    throw new SetupError({ kind: "File", path, source });
  }
}

/// `fs::read_to_string`: the file as UTF-8 text.
export function readText(path: string): string {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (source) {
    throw new SetupError({ kind: "File", path, source });
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (source) {
    throw new SetupError({ kind: "File", path, source });
  }
}

/// `bytes` random bytes as lowercase hex: safe in URLs, shell words and env files.
export function randomHex(bytes: number): string {
  return random(bytes).toString("hex");
}

/// 32 random bytes, base64url without padding, as `contract/pairing.md` describes the setup token.
export function setupToken(): string {
  return random(32).toString("base64url");
}

function random(bytes: number): Buffer {
  try {
    return randomBytes(bytes);
  } catch (source) {
    throw new SetupError({ kind: "Random", source });
  }
}
