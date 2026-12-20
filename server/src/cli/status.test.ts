import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pairing } from "../modules/setup/index.ts";
import { type Sources, codeOnceWritten, loadCode, notThere, servicesLine, show } from "./status.ts";

describe("status", () => {
  test("services print on one line", () => {
    expect(servicesLine({})).toBeUndefined();
    expect(servicesLine({ zulip: "starting", keycloak: "up" })).toBe("services: keycloak up, zulip starting");
    expect(servicesLine(new Map([["zulip", "starting"], ["keycloak", "up"]]))).toBe(
      "services: keycloak up, zulip starting",
    );
  });
});

const enoent = () => Object.assign(new Error("ENOENT: no such file, open pairing.txt"), { code: "ENOENT" });
const eacces = () => Object.assign(new Error("EACCES: permission denied, open pairing.txt"), { code: "EACCES" });

describe("the pairing code of a server that just started", () => {
  test("is read again while the file is not there, until the server has written it", async () => {
    let reads = 0;
    const slept: number[] = [];
    const load = () => {
      reads += 1;
      if (reads < 3) throw enoent();
      return { t: "token" };
    };
    expect(loadCode(load)).toBeUndefined();
    reads = 0;
    expect(await codeOnceWritten(load, 100, 30, async (ms) => void slept.push(ms))).toEqual({ t: "token" });
    expect([reads, slept]).toEqual([3, [100, 100]]);
  });

  test("gives up after its tries when the file never comes", async () => {
    let reads = 0;
    const none = () => {
      reads += 1;
      throw enoent();
    };
    expect(await codeOnceWritten(none, 100, 4, async () => undefined)).toBeUndefined();
    expect(reads).toBe(4);
  });

  test("a file this user cannot read (EACCES) answers at once, with no wait, as before", async () => {
    let reads = 0;
    const slept: number[] = [];
    const denied = () => {
      reads += 1;
      throw eacces();
    };
    expect(await codeOnceWritten(denied, 100, 30, async (ms) => void slept.push(ms))).toBeUndefined();
    expect([reads, slept]).toEqual([1, []]);
  });

  test("tells a missing file from an unreadable one through pairing.load's own error", () => {
    let missing: unknown;
    try {
      pairing.load("/nonexistent-omz-data-dir");
    } catch (error) {
      missing = error;
    }
    expect(notThere(missing)).toBe(true);
    // A pairing file this user may not read, as a non-root `omzero status` meets it.
    const dir = mkdtempSync(join(tmpdir(), "omz-status-"));
    try {
      writeFileSync(pairing.path(dir), "x");
      chmodSync(pairing.path(dir), 0o000);
      let denied: unknown;
      try {
        pairing.load(dir);
      } catch (error) {
        denied = error;
      }
      expect(notThere(denied)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(notThere(eacces())).toBe(false);
    expect(notThere(new Error("invalid pairing code"))).toBe(false);
  });
});

describe("status right after a start", () => {
  // The server answers /healthz before it writes its pairing file, since it listens early.
  // Its state carries the pairing code only for a caller that sends the setup token from that file.
  test("shows the pairing line although the file was not there yet when status began", async () => {
    let written = false;
    const code = { v: 1, h: ["203.0.113.7"], p: 7443, t: "setup-token", f: "ab12" };
    const asked: (string | undefined)[] = [];
    const from: Sources = {
      serviceState: () => "active",
      load: () => {
        if (!written) throw Object.assign(new Error("ENOENT: pairing.txt"), { code: "ENOENT" });
        return code;
      },
      fingerprint: () => "ab12",
      health: async () => {
        written = true; // the server wrote the file while this request waited in its backlog
        return { version: "0.3.0", mode: "setup" } as Awaited<ReturnType<Sources["health"]>>;
      },
      fetchState: async (_base, _pinned, token) => {
        asked.push(token);
        return {
          pairing_code: token === "setup-token" ? "OMZ-CODE" : null,
          needs: "database",
          done: false,
          steps: [],
        } as unknown as Awaited<ReturnType<Sources["fetchState"]>>;
      },
      sleep: async () => undefined,
    };
    const write = process.stdout.write.bind(process.stdout);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await show(7443, from);
    } finally {
      process.stdout.write = write;
    }
    expect(asked).toEqual(["setup-token"]);
    expect(out).toContain("pairing:  OMZ-CODE\n");
    expect(out).toContain("needs:    Database\n");
  });
});
