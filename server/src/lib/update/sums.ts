//! `SHA256SUMS`, the release's list of asset checksums, and the archive name of each build target.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

import { UpdateError } from "./errors.ts";

/// The checksum list every release publishes, in `sha256sum` format.
export const SUMS = "SHA256SUMS";

/// The expected SHA-256 (lowercase hex) of `name` in a `SHA256SUMS` text.
export function expected(sums: string, name: string): string {
  for (const line of sums.split(/\r?\n/)) {
    // `<sum> <name>` or `<sum> *<name>` (binary mode).
    const found = /^([0-9A-Fa-f]{64})\s+\*?(.*)$/.exec(line.trim());
    if (found?.[2] === name) {
      return (found[1] ?? "").toLowerCase();
    }
  }
  throw new UpdateError({ kind: "NoSum", name });
}

/// Lowercase hex SHA-256 of `bytes` (a string is hashed as its UTF-8 bytes).
export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/// Lowercase hex SHA-256 of the file at `path`, read as a stream.
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/// Fails unless `got` is the checksum `SHA256SUMS` lists for `name`.
export function verify(sums: string, name: string, got: string): void {
  const want = expected(sums, name);
  if (want !== got) {
    throw new UpdateError({ kind: "Checksum", name, expected: want, got });
  }
}

/// The release target of a build for `os` and `arch` (Rust's `std::env::consts::{OS, ARCH}` names),
/// as the archives are named.
export function targetOf(os: string, arch: string): string {
  if (os === "linux" && arch === "x86_64") return "x86_64-unknown-linux-gnu";
  if (os === "linux" && arch === "aarch64") return "aarch64-unknown-linux-gnu";
  if (os === "macos" && arch === "aarch64") return "aarch64-apple-darwin";
  if (os === "macos" && arch === "x86_64") return "x86_64-apple-darwin";
  throw new UpdateError({ kind: "Target", os, arch });
}

/// `std::env::consts::OS` for this process.
export function rustOs(platform: string = process.platform): string {
  switch (platform) {
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    case "sunos":
      return "solaris";
    default:
      return platform; // linux, freebsd, openbsd, netbsd, android, aix, …
  }
}

/// `std::env::consts::ARCH` for this process.
export function rustArch(arch: string = process.arch): string {
  switch (arch) {
    case "x64":
      return "x86_64";
    case "arm64":
      return "aarch64";
    case "ia32":
      return "x86";
    case "ppc64":
      return "powerpc64";
    case "ppc":
      return "powerpc";
    case "loong64":
      return "loongarch64";
    case "mipsel":
      return "mips";
    case "mips64el":
      return "mips64";
    default:
      return arch; // arm, riscv64, s390x, mips, …
  }
}

/// `omzero-<target>.tar.gz` for this build.
export function archiveName(): string {
  return archiveFor(rustOs(), rustArch());
}

/// `omzero-<target>.tar.gz` for a build on `os` and `arch`.
export function archiveFor(os: string, arch: string): string {
  return `omzero-${targetOf(os, arch)}.tar.gz`;
}
