import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AppState, Config, SocketAddr } from "../../core/index.ts";
import type { Endpoint, ServiceSpec } from "../../lib/runtime/index.ts";
import {
  apply,
  daemonAddress,
  dropV011Urls,
  type Entry,
  isV011Loopback,
  lacksUrls,
  missing,
  moved,
  resolve,
  save,
  serveOnHost,
  upstream,
} from "./endpoints.ts";
import { Bundled, CHAT_SERVICE, KEYCLOAK_SERVICE } from "./services.ts";

function endpoint(name: string, addr: string): Endpoint {
  const parsed = SocketAddr.parse(addr);
  if (parsed === null) throw new Error(`bad address ${addr}`);
  return { name, addr: parsed };
}

function tempDir(): { path: string; [Symbol.dispose](): void } {
  const path = mkdtempSync(join(tmpdir(), "omz-endpoints-"));
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

const none = () => undefined;

function filled(): Config {
  const config = Config.default();
  config.keycloak.url = "http://10.43.0.6:8180/kc";
  config.vault.url = "http://10.43.0.7:8280/vault";
  config.zulip.url = "http://10.43.0.8:80";
  config.runtime.keycloakHealthUrl = "http://10.43.0.6:9180/kc/health/ready";
  return config;
}

describe("endpoints", () => {
  // Not in the Rust tests: a handler future dropped mid-`kubectl` killed the child. Here the request's signal
  // does the same: the running command dies, no later one starts, and the call rejects with the signal's reason.
  test("serving on a host stops its kubectl when the request goes away", async () => {
    using dir = tempDir();
    const log = join(dir.path, "argv.log");
    const program = join(dir.path, "k3s");
    writeFileSync(program, `#!/bin/sh\necho "$$ $*" >> '${log}'\nexec sleep 30\n`, { mode: 0o755 });
    const config = Config.default();
    config.runtime.k3s = program;
    const state = { config: () => config } as unknown as AppState;
    const spec: ServiceSpec = { name: "omz-erp", hostname: "omz-erp", containers: [], ports: [{ name: "http", port: 80 }], volumes: [], hostAliases: [] };
    const lines = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : []);
    const controller = new AbortController();
    const reason = new Error("the request went away");
    const pending = serveOnHost(state, "erp", "erp", spec, "http", { signal: controller.signal });
    for (let i = 0; i < 200 && lines().length === 0; i++) await Bun.sleep(10);
    expect(lines()).toHaveLength(1);
    controller.abort(reason);
    expect(await pending.then(() => undefined, (error: unknown) => error)).toBe(reason);
    const [pid] = (lines()[0] ?? "").split(" ");
    let alive = true;
    for (let i = 0; i < 200 && alive; i++) {
      try {
        process.kill(Number(pid), 0);
        await Bun.sleep(10);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    await Bun.sleep(100);
    expect(lines()).toHaveLength(1);
    // An already aborted signal runs nothing at all.
    const again = serveOnHost(state, "erp", "erp", spec, "http", { signal: controller.signal });
    expect(await again.then(() => undefined, (error: unknown) => error)).toBe(reason);
    expect(lines()).toHaveLength(1);
  });

  test("a host proxies to the named port where the runtime runs it", () => {
    const endpoints = [endpoint("http", "10.43.0.8:8180"), endpoint("management", "10.43.0.8:9180")];
    expect(upstream(endpoints, "management")).toBe("10.43.0.8:9180");
    expect(upstream(endpoints, "http")).toBe("10.43.0.8:8180");
    expect(upstream(endpoints, "admin")).toBeUndefined();
  });

  test("urls come from the service ports and only fill gaps", () => {
    const config = Config.default();
    const keycloak = [endpoint("http", "10.43.0.6:8180"), endpoint("management", "10.43.0.6:9180")];
    expect(missing(config, Bundled.Keycloak, keycloak)).toEqual([
      ["keycloak", "url", "http://10.43.0.6:8180/kc"],
      ["runtime", "keycloak_health_url", "http://10.43.0.6:9180/kc/health/ready"],
    ]);
    const vault = [endpoint("http", "192.0.2.10:30280")];
    expect(missing(config, Bundled.Vaultwarden, vault)).toEqual([
      ["vault", "url", "http://192.0.2.10:30280/vault"],
    ]);
    const zulip = [endpoint("http", "10.43.0.8:80")];
    expect(missing(config, Bundled.Zulip, zulip)).toEqual([["zulip", "url", "http://10.43.0.8:80"]]);
    expect(missing(config, Bundled.Zulip, []).length).toBe(0);
    config.keycloak.url = "http://mine/kc";
    config.zulip.url = "http://mine";
    expect(missing(config, Bundled.Keycloak, keycloak).length).toBe(1);
    expect(missing(config, Bundled.Zulip, zulip).length).toBe(0);
  });

  test("one missing url is enough to look them up", () => {
    expect(lacksUrls(filled())).toBe(false);
    const clears: ((config: Config) => void)[] = [
      (config) => (config.keycloak.url = undefined),
      (config) => (config.vault.url = undefined),
      (config) => (config.zulip.url = undefined),
      (config) => (config.runtime.keycloakHealthUrl = undefined),
    ];
    for (const clear of clears) {
      const config = filled();
      clear(config);
      expect(lacksUrls(config)).toBe(true);
    }
  });

  test("found values land in the config and the file", () => {
    const config = Config.default();
    expect(lacksUrls(config)).toBe(true);
    const entries: Entry[] = [
      ["keycloak", "url", "http://10.43.0.6:8180/kc"],
      ["runtime", "keycloak_health_url", "http://10.43.0.6:9180/kc/health/ready"],
      ["vault", "url", "http://10.43.0.7:8280/vault"],
      ["zulip", "url", "http://10.43.0.8:80"],
      ["runtime", "daemon_address", "192.0.2.5"],
      ["runtime", "unknown", "x"],
    ];
    apply(config, entries);
    expect(lacksUrls(config)).toBe(false);
    expect(config.vault.url).toBe("http://10.43.0.7:8280/vault");
    expect(config.runtime.daemonAddress).toBe("192.0.2.5");
    using dir = tempDir();
    const path = join(dir.path, "server.toml");
    writeFileSync(path, 'listen = "0.0.0.0:7443"\n[runtime]\nnamespace = "omz"\n');
    save(path, [], entries.slice(0, 5));
    const saved = Config.loadWith(path, none);
    expect(saved.listen.port).toBe(7443);
    expect(saved.keycloak.url).toBe(config.keycloak.url);
    expect(saved.zulip.url).toBe(config.zulip.url);
    expect(saved.runtime.keycloakHealthUrl).toBe(config.runtime.keycloakHealthUrl);
    expect(saved.runtime.daemonAddress).toBe(config.runtime.daemonAddress);
    const fresh = join(dir.path, "new.toml");
    save(fresh, [], entries.slice(2, 3));
    const made = Config.loadWith(fresh, none);
    expect(made.vault.url).toBe(config.vault.url);
    writeFileSync(path, "not toml [");
    expect(() => save(path, [], entries)).toThrow();
  });

  test("the v011 loopback urls are dropped and others kept", () => {
    for (const url of [
      "http://127.0.0.1:8180/kc",
      "http://127.0.0.1:8280/vault",
      "http://127.0.0.1:8380",
      "http://localhost:8180/kc",
      "http://[::1]:8380/",
    ]) {
      expect([url, isV011Loopback(url)]).toEqual([url, true]);
    }
    for (const url of [
      "http://10.43.0.6:8180/kc",
      "http://127.0.0.1:30280/vault",
      "http://127.0.0.1/kc",
      "http://192.0.2.10:8380",
      "not a url",
    ]) {
      expect([url, isV011Loopback(url)]).toEqual([url, false]);
    }
    const config = Config.default();
    config.keycloak.url = "http://127.0.0.1:8180/kc";
    config.vault.url = "http://10.43.0.7:8280/vault";
    config.zulip.url = "http://127.0.0.1:8380";
    expect(dropV011Urls(config)).toEqual(["keycloak", "zulip"]);
    expect(config.keycloak.url).toBeUndefined();
    expect(config.vault.url).toBe("http://10.43.0.7:8280/vault");
    expect(config.zulip.url).toBeUndefined();
    expect(dropV011Urls(config)).toEqual([]);
  });

  test("a dropped url leaves the file unless a new one replaces it", () => {
    using dir = tempDir();
    const path = join(dir.path, "server.toml");
    writeFileSync(
      path,
      '[keycloak]\nurl = "http://127.0.0.1:8180/kc"\nadmin_user = "admin"\n' +
        '[vault]\nurl = "http://127.0.0.1:8280/vault"\n' +
        '[zulip]\nurl = "http://127.0.0.1:8380"\n',
    );
    const found: Entry[] = [["keycloak", "url", "http://10.43.0.6:8180/kc"]];
    save(path, ["keycloak", "vault", "ghost"], found);
    const saved = Config.loadWith(path, none);
    expect(saved.keycloak.url).toBe("http://10.43.0.6:8180/kc");
    expect(saved.keycloak.adminUser).toBe("admin");
    expect(saved.vault.url).toBeUndefined();
    expect(saved.zulip.url).toBe("http://127.0.0.1:8380");
  });

  test("saved urls follow a service k3s reaches at a new address", async () => {
    using dir = tempDir();
    const log = join(dir.path, "argv.log");
    const program = join(dir.path, "k3s");
    const keycloak =
      '{"spec":{"clusterIP":"10.43.0.60","ports":[{"name":"http","port":8180},{"name":"management","port":9180}]}}';
    const chat = '{"spec":{"clusterIP":"10.43.0.8","ports":[{"name":"http","port":80}]}}';
    // The Vaultwarden Service is not there yet, so its saved URL stays.
    writeFileSync(
      program,
      `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n` +
        `*" ${KEYCLOAK_SERVICE} "*) echo '${keycloak}' ;;\n*" ${CHAT_SERVICE} "*) echo '${chat}' ;;\nesac\n`,
      { mode: 0o755 },
    );
    const path = join(dir.path, "server.toml");
    writeFileSync(
      path,
      '[keycloak]\nurl = "http://10.43.0.6:8180/kc"\nadmin_user = "admin"\n' +
        '[vault]\nurl = "http://10.43.0.7:8280/vault"\n[zulip]\nurl = "http://10.43.0.8:80"\n' +
        '[runtime]\nkeycloak_health_url = "http://10.43.0.6:9180/kc/health/ready"\n',
    );
    const config = filled();
    config.runtime.k3s = program;
    config.runtime.daemonAddress = "192.0.2.5";
    await resolve(config, path);
    expect(config.keycloak.url).toBe("http://10.43.0.60:8180/kc");
    expect(config.runtime.keycloakHealthUrl).toBe("http://10.43.0.60:9180/kc/health/ready");
    expect(config.vault.url).toBe("http://10.43.0.7:8280/vault");
    expect(config.zulip.url).toBe("http://10.43.0.8:80");
    const saved = Config.loadWith(path, none);
    expect(saved.keycloak.url).toBe("http://10.43.0.60:8180/kc");
    expect(saved.keycloak.adminUser).toBe("admin");
    expect(saved.runtime.keycloakHealthUrl).toBe("http://10.43.0.60:9180/kc/health/ready");
    expect(saved.vault.url).toBe("http://10.43.0.7:8280/vault");
    expect(saved.zulip.url).toBe("http://10.43.0.8:80");
    const lines = readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toStartWith("kubectl get ");
  });

  test("saved urls stay when k3s cannot be asked", async () => {
    using dir = tempDir();
    const program = join(dir.path, "k3s");
    writeFileSync(program, "#!/bin/sh\necho 'the cluster is down' >&2\nexit 1\n", { mode: 0o755 });
    const path = join(dir.path, "server.toml");
    const text = '[keycloak]\nurl = "http://10.43.0.6:8180/kc"\n';
    writeFileSync(path, text);
    const config = filled();
    config.runtime.k3s = program;
    config.runtime.daemonAddress = "192.0.2.5";
    await resolve(config, path);
    expect(config.keycloak.url).toBe("http://10.43.0.6:8180/kc");
    expect(config.zulip.url).toBe("http://10.43.0.8:80");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("only saved urls that differ have moved", () => {
    const config = filled();
    config.vault.url = undefined;
    const keycloak = [endpoint("http", "10.43.0.6:8180"), endpoint("management", "10.43.0.9:9180")];
    expect(moved(config, Bundled.Keycloak, keycloak)).toEqual([
      ["runtime", "keycloak_health_url", "http://10.43.0.9:9180/kc/health/ready"],
    ]);
    expect(moved(config, Bundled.Vaultwarden, [endpoint("http", "10.43.0.70:8280")])).toEqual([]);
    expect(moved(config, Bundled.Zulip, [])).toEqual([]);
  });

  test("the daemon address skips the loopback", () => {
    const hosts = ["127.0.0.1", "192.0.2.5"];
    expect(daemonAddress(hosts)).toBe("192.0.2.5");
    expect(daemonAddress(hosts.slice(0, 1))).toBeUndefined();
  });
});
