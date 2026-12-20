import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config } from "../core/index.ts";
import { SocketAddr } from "../core/net.ts";
import { localAdmin, tls as setupTls } from "../modules/setup/index.ts";
import { force, loadClientFor, loadLocalWanted } from "./local.ts";

describe("local root access", () => {
  test("--local forces local root access", async () => {
    force();
    try {
      expect(await loadLocalWanted()).toBe(true);
    } finally {
      // Other test files run in this process: left on, their commands would read this machine's server.toml.
      force(false);
    }
  });

  test("the local client pins the server certificate and sends the token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-local-"));
    try {
      const config = new Config();
      config.listen = SocketAddr.of("0.0.0.0", 7555);
      config.dataDir = dir;
      expect(loadClientFor(config)).rejects.toThrow();
      const tls = await setupTls.createOrLoad(config, setupTls.names([]));
      localAdmin.rotate(dir);
      const client = await loadClientFor(config);
      expect(client.base).toBe("https://127.0.0.1:7555");
      expect(client.pinned()).toBe(tls.fingerprint());
      const token = localAdmin.read(dir);
      expect(client.localHeader()).toBe(`Local ${token}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
