import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Actor,
  OmzError,
  SocketAddr,
} from "../../core/index.ts";
import { actor, isLoopback, type Peer, read, rotate, tokenPath } from "./local_admin.ts";

/// A `HeaderMap` holding `value` as it is: fetch's `Headers` would trim the trailing space of `Local `.
function headers(value: string): Headers {
  const map = new Headers();
  return { get: (name: string) => (name.toLowerCase() === "authorization" ? value : map.get(name)) } as Headers;
}

function peer(text: string): Peer | undefined {
  const addr = SocketAddr.parse(text);
  return addr === null ? undefined : { address: addr.ip, port: addr.port };
}

function tempdir(): string {
  return mkdtempSync(join(tmpdir(), "omz-local-admin-"));
}

/// `Some(Err(Error::Unauthorized))`.
function unauthorized(run: () => unknown): boolean {
  try {
    run();
  } catch (error) {
    return error instanceof OmzError && error.kind === "unauthorized";
  }
  return false;
}

describe("local admin", () => {
  test("rotation writes a new root only token", () => {
    const dir = tempdir();
    try {
      rotate(dir);
      const first = read(dir);
      expect(first.length).toBe(64);
      expect(statSync(tokenPath(dir)).mode & 0o777).toBe(0o600);
      rotate(dir);
      expect(read(dir)).not.toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("only the current token over the loopback is local root", () => {
    const dir = tempdir();
    try {
      expect(actor(dir, new Headers(), peer("127.0.0.1:5000"))).toBeUndefined();
      expect(actor(dir, headers("Bearer x"), peer("127.0.0.1:5000"))).toBeUndefined();
      // No token file yet: nothing is accepted, not even an empty token.
      expect(unauthorized(() => actor(dir, headers("Local "), peer("127.0.0.1:5000")))).toBe(true);
      rotate(dir);
      const token = read(dir);
      const good = headers(`Local ${token}`);
      expect(actor(dir, good, peer("127.0.0.1:5000"))?.equals(Actor.localRoot())).toBe(true);
      expect(actor(dir, good, peer("[::1]:5000"))?.equals(Actor.localRoot())).toBe(true);
      expect(unauthorized(() => actor(dir, good, peer("203.0.113.7:5000")))).toBe(true);
      expect(unauthorized(() => actor(dir, good, undefined))).toBe(true);
      expect(unauthorized(() => actor(dir, headers("Local wrong"), peer("127.0.0.1:5000")))).toBe(true);
      rotate(dir);
      expect(unauthorized(() => actor(dir, good, peer("127.0.0.1:5000")))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // `IpAddr::is_loopback` (no Rust twin).
  test("loopback is 127/8 and ::1 only", () => {
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("127.255.1.2")).toBe(true);
    expect(isLoopback("::1")).toBe(true);
    expect(isLoopback("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isLoopback("::ffff:127.0.0.1")).toBe(false);
    expect(isLoopback("128.0.0.1")).toBe(false);
    expect(isLoopback("not an ip")).toBe(false);
  });
});
