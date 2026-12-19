/// The generated address corpus for the `net.ts` differential test: IPv4, IPv6 (compressed, uppercase, dotted
/// tails, zone ids), socket addresses (`a.b.c.d:port`, `[v6%scope]:port`) and broken forms of each. The generator
/// is seeded, so every run yields the same inputs; `oracle.rs` prints what Rust's `std::net` makes of them.
///
/// Regenerate `oracle.json` after changing this file (from `server/`):
///   bun src/core/testdata/net/corpus.ts > corpus.txt
///   rustc -O -o oracle src/core/testdata/net/oracle.rs && ./oracle < corpus.txt > rust.txt
///   bun src/core/testdata/net/corpus.ts --digest rust.txt > src/core/testdata/net/oracle.json

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SEED = 0x5eed_2026;
export const COUNT = 200_000;
export const CHUNK = 1_000;

/// mulberry32: a small seeded generator, so the corpus is the same on every machine.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OCTETS = ["0", "1", "9", "10", "99", "127", "192", "254", "255", "256", "300", "999", "1000", "01", "00", "001", "010", "", " 1", "+1", "-1", "a"];
const GROUPS = ["0", "1", "a", "F", "ff", "db8", "DB8", "2001", "fe80", "ffff", "FFFF", "0000", "0001", "00000", "10000", "abcd", "AbCd", "fffff", "g", "", "12345"];
const PORTS = ["0", "1", "80", "443", "7443", "9000", "65535", "65536", "99999", "00080", "00000000000000000080", "", "+1", "-1", "1a", "4294967296", "18446744073709551616"];
const SCOPES = ["0", "1", "2", "007", "4294967295", "4294967296", "", "eth0", "-1"];
const NOISE = "0123456789abcdefABCDEF:.[]% ";

/// The `count` inputs the generator yields for `seed`.
export function corpus(seed = SEED, count = COUNT): string[] {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const octet = (): string => (r() < 0.75 ? String(Math.floor(r() * 256)) : pick(OCTETS));
  const v4 = (): string => {
    const parts = r() < 0.85 ? 4 : pick([1, 2, 3, 5]);
    return Array.from({ length: parts }, octet).join(".");
  };
  const group = (): string => {
    if (r() < 0.5) {
      const g = Math.floor(r() * 0x10000).toString(16);
      return r() < 0.2 ? g.toUpperCase() : r() < 0.1 ? g.padStart(4, "0") : g;
    }
    return r() < 0.3 ? "0" : pick(GROUPS);
  };
  const v6 = (): string => {
    const dotted = r() < 0.25;
    const total = r() < 0.8 ? (dotted ? 6 : 8) : Math.floor(r() * 10);
    const groups = Array.from({ length: total }, group);
    if (dotted) groups.push(r() < 0.8 ? `${Math.floor(r() * 256)}.${Math.floor(r() * 256)}.${octet()}.${octet()}` : v4());
    if (r() < 0.2) groups.splice(0, Math.min(groups.length, 6), "0", "0", "0", "0", "0", "ffff");
    let text = groups.join(":");
    if (r() < 0.6) {
      // Compress a run of groups into `::`, sometimes at an edge, sometimes twice.
      const parts = text.split(":");
      const at = Math.floor(r() * (parts.length + 1));
      const len = Math.floor(r() * Math.max(1, parts.length - at + 1));
      parts.splice(at, len, at === 0 || at + len >= parts.length ? ":" : "");
      text = parts.join(":").replace(/:{3,}/, r() < 0.9 ? "::" : ":::");
      if (r() < 0.03) text = `${text}::1`;
    }
    if (r() < 0.05) text = `${text}%${pick(SCOPES)}`;
    if (r() < 0.03) text = `[${text}]`;
    return text;
  };
  const socket = (): string => {
    const port = r() < 0.7 ? String(Math.floor(r() * 65536)) : pick(PORTS);
    const kind = r();
    if (kind < 0.4) return `${v4()}:${port}`;
    if (kind < 0.85) return `[${v6()}${r() < 0.2 ? `%${pick(SCOPES)}` : ""}]:${port}`;
    if (kind < 0.9) return `${v6()}:${port}`;
    if (kind < 0.95) return `[${v4()}]:${port}`;
    return `[${v6()}]`;
  };
  const noise = (): string => Array.from({ length: Math.floor(r() * 24) }, () => pick([...NOISE])).join("");
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const kind = r();
    out.push(kind < 0.25 ? v4() : kind < 0.6 ? v6() : kind < 0.95 ? socket() : noise());
  }
  return out;
}

/// The SHA-256 of each `CHUNK` lines of oracle output, so a mismatch names the chunk it sits in.
export function chunkDigests(lines: string[]): string[] {
  const digests: string[] = [];
  for (let i = 0; i < lines.length; i += CHUNK) {
    digests.push(createHash("sha256").update(lines.slice(i, i + CHUNK).join("\n")).digest("hex"));
  }
  return digests;
}

if (import.meta.main) {
  const digestAt = process.argv.indexOf("--digest");
  if (digestAt < 0) {
    process.stdout.write(`${corpus().join("\n")}\n`);
  } else {
    const lines = readFileSync(process.argv[digestAt + 1] ?? "", "utf8").replace(/\n$/, "").split("\n");
    const accepted = [0, 1, 2, 3].map((col) => lines.filter((l) => l.split("|")[col] !== "-").length);
    const oracle = { seed: SEED, count: lines.length, chunk: CHUNK, accepted: { ip: accepted[0], ipv4: accepted[1], ipv6: accepted[2], socket: accepted[3] }, chunkSha256: chunkDigests(lines) };
    process.stdout.write(`${JSON.stringify(oracle, null, 2)}\n`);
  }
}
