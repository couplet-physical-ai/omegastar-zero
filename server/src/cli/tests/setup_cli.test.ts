
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { pairing } from "../../modules/setup/index.ts";
import {
  NO_K3S,
  Running,
  TempDir,
  describeOutput,
  freePort,
  lossy,
  omzero as run,
  sleep,
  spawnOmzero,
  utf8,
} from "./support/omzero.ts";

function omzero(args: readonly string[], config: string) {
  return run(args, { set: { OMZ_CONFIG: config } });
}

function configIn(dir: string, port: number): string {
  const path = join(dir, "server.toml");
  // Beyond the Rust test's two keys: loopback service URLs, so setup does not ask K3s for them (the Rust test
  // needs K3s on the machine; this one runs anywhere). Nothing listens there; the services count as not ready.
  writeFileSync(path, `listen = "127.0.0.1:${port}"\ndata_dir = "${dir}"\n${NO_K3S}`);
  return path;
}

describe("setup cli", () => {
  test("pair prints the saved code", async () => {
    using dir = new TempDir();
    const config = configIn(dir.path, 7443);
    const missing = await omzero(["pair"], config);
    expect(missing.code).toBe(1);
    expect(lossy(missing.stderr).includes("no pairing code")).toBe(true);

    const code: pairing.PairingCode = {
      v: 1,
      h: ["203.0.113.7"],
      p: 7443,
      t: "tok",
      f: "ab",
    };
    writeFileSync(pairing.path(dir.path), pairing.PairingCode.encode(code));
    const output = await omzero(["pair"], config);
    expect(output.code).toBe(0);
    expect(utf8(output.stdout)).toBe(`${pairing.PairingCode.encode(code)}\n`);
    expect(lossy(output.stderr).includes("https://203.0.113.7:7443/install#t=tok")).toBe(true);
  }, 60_000);

  test("install needs root", async () => {
    using dir = new TempDir();
    const config = configIn(dir.path, 7443);
    for (const args of [
      ["install", "--yes"],
      ["install", "--watch"],
    ]) {
      const output = await omzero(args, config);
      expect(output.code, JSON.stringify(args)).toBe(1);
      expect(lossy(output.stderr).includes("the installer needs root"), JSON.stringify(args)).toBe(true);
    }
  }, 60_000);

  test("status shows the setup progress of the local server", async () => {
    using dir = new TempDir();
    const port = await freePort();
    const config = configIn(dir.path, port);
    // `using` keeps the server running until the test ends; nothing else reads it.
    // oxlint-disable-next-line no-underscore-dangle
    using _server = new Running(
      spawnOmzero(["serve", "--config", config], {
        remove: ["OMZ_DATABASE_URL"],
        set: { OMZ_PUBLIC_IP: "203.0.113.7" },
        stderr: "ignore",
      }),
    );
    const deadline = Date.now() + 10_000;
    let stdout: string;
    for (;;) {
      const output = await omzero(["status"], config);
      if (output.code === 0) {
        stdout = utf8(output.stdout);
        break;
      }
      expect(Date.now() < deadline, describeOutput(output)).toBe(true);
      await sleep(100);
    }
    const code = pairing.load(dir.path);
    expect(code.h[0] === "203.0.113.7").toBe(true);
    expect(stdout.includes("mode:     setup"), stdout).toBe(true);
    expect(stdout.includes(`pairing:  ${pairing.PairingCode.encode(code)}`), stdout).toBe(true);
    expect(stdout.includes("needs:    Database"), stdout).toBe(true);
    expect(stdout.includes("Download service images"), stdout).toBe(true);
    expect(stdout.includes(`https://127.0.0.1:${port}`), stdout).toBe(true);
  }, 60_000);
});
