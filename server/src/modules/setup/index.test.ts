import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AppState, Config, setupAuthenticator, SocketAddr } from "../../core/index.ts";
import { host, pairing, Prepared, prepareFor, running, spec, start, tls } from "./index.ts";

async function preparedApp(): Promise<[string, AppState, Prepared]> {
  const dir = mkdtempSync(join(tmpdir(), "omz-setup-"));
  const config = Config.default();
  config.listen = SocketAddr.of("127.0.0.1", 7555);
  config.dataDir = dir;

  // The service URLs are given, so preparing needs no K3s node.
  config.keycloak.url = "http://192.0.2.10:30900/kc";
  config.vault.url = "http://192.0.2.10:30901";
  config.zulip.url = "http://192.0.2.10:30902";
  config.runtime.keycloakHealthUrl = "http://192.0.2.10:30900/kc/health/ready";
  const path = join(dir, "server.toml");
  const publicIp = host.PublicIp.Given("203.0.113.7");
  const [completed, prepared] = await prepareFor(config, path, publicIp);
  const saved = Config.load(path);
  const token = completed.setupToken;
  expect(token).toBeDefined();
  expect(saved.setupToken?.expose()).toBe(token?.expose());
  expect(completed.keycloak.adminPassword).toBeDefined();
  expect(prepared.fingerprint()).toBe(tls.fingerprint(completed));
  expect(prepared.fingerprint().length).toBe(64);
  expect(() => prepared.serverConfig()).not.toThrow();
  const app = AppState.new(completed, [spec()], setupAuthenticator);
  return [dir, app, prepared];
}

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

describe("setup module", () => {
  test("start saves the pairing code and serves the setup routes", async () => {
    const [dir, app, prepared] = await preparedApp();
    const fingerprint = prepared.fingerprint();
    const setup = await start(app, prepared);
    expect(running()).toBeDefined();
    const code = pairing.load(dir);
    expect(code.v).toBe(1);
    expect(code.h[0]).toBe("203.0.113.7");
    expect(code.h[code.h.length - 1]).toBe("127.0.0.1");
    expect(code.h.filter((h) => h === "127.0.0.1").length).toBe(1);
    expect(code.p).toBe(7555);
    const token = app.config().setupToken;
    expect(code.t).toBe(token?.expose() ?? "");
    expect(code.f).toBe(fingerprint);
    expect(setup.pairingCode()).toBe(pairing.PairingCode.encode(code));
    expect(existsSync(join(dir, "setup.json"))).toBe(true);

    const module = spec();
    expect([module.id, module.defaultEnabled]).toEqual(["setup", true]);
    expect(module.migrations).not.toBeNull();
    expect(Object.keys(module.openapi().paths ?? {})).toContain("/api/setup/state");
    const response = await module.routes(app).request("/api/setup/state");
    expect(response.status).toBe(200);
    const state = (await response.json()) as { steps: { id: string }[] };
    expect(state.steps[0]?.id).toBe("images");
  });

  // The code holds the setup token. The log says where setup waits; the code stays in `pairing.txt`.
  test("start logs where setup waits but not the pairing code", async () => {
    const [dir, app, prepared] = await preparedApp();
    let log = "";
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      log += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
      return true;
    });
    try {
      await start(app, prepared);
    } finally {
      spy.mockRestore();
    }
    const code = pairing.load(dir);
    expect(log).toContain(pairing.PairingCode.origin(code));
    expect(log).not.toContain(code.t);
    expect(log).not.toContain(pairing.PairingCode.encode(code));
  });

  test("a completed server writes no pairing code", async () => {
    const [dir, app, prepared] = await preparedApp();
    app.setMode("ready");
    await start(app, prepared);
    expect(() => pairing.load(dir)).toThrow();
    expect(existsSync(join(dir, "setup.json"))).toBe(false);
  });

  // Beyond the Rust tests: the document and the routes describe the same operations.
  test("every documented operation has a route", async () => {
    if (running() === undefined) {
      const [, app, prepared] = await preparedApp();
      await start(app, prepared);
    }
    const setup = running();
    expect(setup).toBeDefined();
    const document = spec().openapi();
    expect(document.info.version).not.toBe("<version>");
    const operations: string[] = [];
    for (const [path, item] of Object.entries(document.paths)) {
      for (const method of Object.keys(item)) {
        if (METHODS.includes(method)) operations.push(`${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ":$1")}`);
      }
    }
    expect(Object.keys(document.paths).length).toBe(22);
    expect(operations.length).toBe(28);
    const app = spec().routes(setup?.app() as AppState);
    const routes = new Set(app.routes.filter((route) => route.method !== "ALL").map((r) => `${r.method} ${r.path}`));
    const missing = operations.filter((operation) => !routes.has(operation));
    expect(missing).toEqual([]);
  });
});
