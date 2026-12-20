
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  Running,
  TempDir,
  NO_K3S,
  crateVersion,
  freePort,
  lossy,
  omzero as run,
  sleep,
  spawnOmzero,
  utf8,
} from "./support/omzero.ts";

function omzero(args: readonly string[]) {
  return run(args, { remove: ["OMZ_CONFIG"] });
}

/// `GET url`, trusting the server's own self-signed certificate at `certPath` (written once the server
/// starts), retried for 10 s until the server answers.
async function health(url: string, certPath: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const response = await fetch(url, {
        tls: { ca: readFileSync(certPath, "utf8") },
        signal: AbortSignal.timeout(5_000),
      });
      return (await response.json()) as Record<string, unknown>;
    } catch {
      expect(Date.now() < deadline, `no answer from ${url}`).toBe(true);
      await sleep(100);
    }
  }
}

describe("cli", () => {
  test("version prints the crate version", async () => {
    const output = await omzero(["version"]);
    expect(output.code).toBe(0);
    expect(utf8(output.stdout)).toBe(`omzero ${crateVersion()}\n`);
  }, 60_000);

  test("serve with a broken config exits 1", async () => {
    using dir = new TempDir();
    const config = join(dir.path, "server.toml");
    writeFileSync(config, "listen = 7\n");
    const output = await omzero(["serve", "--config", config]);
    expect(output.code).toBe(1);
    const stderr = utf8(output.stderr);
    expect(stderr.includes("invalid config file"), stderr).toBe(true);
  }, 60_000);

  test("serve answers health over tls and stops on sigterm", async () => {
    using dir = new TempDir();
    const port = await freePort();
    const config = join(dir.path, "server.toml");
    // NO_K3S: beyond the Rust test, so the daemon starts on a machine without K3s.
    writeFileSync(config, `listen = "127.0.0.1:${port}"\ndata_dir = "${dir.path}"\n${NO_K3S}`);
    using running = new Running(
      spawnOmzero(["serve", "--config", config], {
        remove: ["OMZ_DATABASE_URL"],
        set: { OMZ_PUBLIC_IP: "none", RUST_LOG: "info" },
        stderr: "pipe",
      }),
    );
    const child = running.child;
    const stderr = child.stderr;
    if (!(stderr instanceof ReadableStream)) throw new Error("stderr is not piped");
    const log = new Response(stderr).arrayBuffer();

    const body = await health(`https://127.0.0.1:${port}/healthz`, join(dir.path, "tls/cert.pem"));
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("setup");
    expect(body.version).toBe(crateVersion());

    child.kill("SIGTERM");
    const deadline = Date.now() + 5_000;
    while (child.exitCode === null && child.signalCode === null) {
      expect(Date.now() < deadline, "omzero did not stop on SIGTERM").toBe(true);
      await sleep(100);
    }
    expect(child.exitCode, `exit ${child.exitCode} signal ${child.signalCode}`).toBe(0);
    const text = lossy(new Uint8Array(await log));
    expect(text.includes("fingerprint="), text).toBe(true);
    expect(text.includes("serving"), text).toBe(true);
    expect(existsSync(join(dir.path, "tls/cert.pem"))).toBe(true);
  }, 60_000);
});
