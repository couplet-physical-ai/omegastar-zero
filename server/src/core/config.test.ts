import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BOUNCER_PORT,
  Config,
  ConfigError,
  DAEMON_HOST,
  INTERNAL_PORT,
  K3S_CONFIG,
  KEYCLOAK_HEALTH_URL,
  Secret,
} from "./config.ts";
import { parseIpAddr, SocketAddr } from "./net.ts";

function env(pairs: [string, string][]): (name: string) => string | undefined {
  const map = new Map(pairs);
  return (name) => map.get(name);
}

function loadError(run: () => Config): ConfigError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError");
}

describe("config", () => {
  const dir = mkdtempSync(join(tmpdir(), "omz-config-"));
  let count = 0;
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function file(text: string): string {
    count += 1;
    const path = join(dir, `server-${count}.toml`);
    writeFileSync(path, text);
    return path;
  }

  test("missing file gives defaults", () => {
    const config = Config.load("/nonexistent/omz/server.toml");
    expect(config).toEqual(Config.default());
  });

  test("the default matches the Rust default", () => {
    const config = Config.default();
    expect(config.listen.toString()).toBe("0.0.0.0:7443");
    expect(config.dataDir).toBe("/var/lib/omegastar-zero");
    expect(config.tlsCert).toBeUndefined();
    expect(config.tlsKey).toBeUndefined();
    expect(config.databaseUrl).toBeUndefined();
    expect(config.setupToken).toBeUndefined();
    expect(config.domain).toBeUndefined();
    expect(config.webDir).toBeUndefined();
    expect(config.keycloak).toEqual({});
    expect(config.acme.directory).toBeUndefined();
    expect(config.runtime.access).toBe("cluster_ip");
    expect(config.bouncer).toEqual({});
    expect(config.services).toEqual({ internalPort: INTERNAL_PORT });
  });

  test("file values are read", () => {
    const path = file(`
            listen = "127.0.0.1:9000"
            database_url = "postgres://db/omz"
            domain = "work.example.com"
            data_dir = "/srv/omz"
            [keycloak]
            url = "http://127.0.0.1:8080"
            admin_user = "admin"
            admin_password = "pw"
            `);
    const config = Config.load(path);
    expect(config.listen.toString()).toBe("127.0.0.1:9000");
    expect(config.databaseUrl?.equals(new Secret("postgres://db/omz"))).toBe(true);
    expect(config.domain).toBe("work.example.com");
    expect(config.dataDir).toBe("/srv/omz");
    expect(config.keycloak.url).toBe("http://127.0.0.1:8080");
    expect(config.keycloak.adminUser).toBe("admin");
    expect(config.keycloak.adminPassword?.expose()).toBe("pw");
  });

  test("env overrides file", () => {
    const path = file('listen = "127.0.0.1:9000"\ndomain = "a.example.com"\n');
    const config = Config.loadWith(
      path,
      env([
        ["OMZ_LISTEN", "127.0.0.1:9100"],
        ["OMZ_TLS_CERT", "/c.pem"],
        ["OMZ_TLS_KEY", "/k.pem"],
        ["OMZ_DATABASE_URL", "postgres://env/omz"],
        ["OMZ_SETUP_TOKEN", "tok"],
        ["OMZ_DOMAIN", "b.example.com"],
        ["OMZ_DATA_DIR", "/data/omz"],
        ["OMZ_WEB_DIR", "/web"],
        ["OMZ_VAULT_URL", "http://vault"],
        ["OMZ_ZULIP_ADMIN_USER", "zadmin"],
        ["OMZ_KEYCLOAK_ADMIN_PASSWORD", "kpw"],
      ]),
    );
    expect(config.listen.toString()).toBe("127.0.0.1:9100");
    expect(config.tlsCert).toBe("/c.pem");
    expect(config.tlsKey).toBe("/k.pem");
    expect(config.databaseUrl?.equals(new Secret("postgres://env/omz"))).toBe(true);
    expect(config.setupToken?.equals(new Secret("tok"))).toBe(true);
    expect(config.domain).toBe("b.example.com");
    expect(config.dataDir).toBe("/data/omz");
    expect(config.webDir).toBe("/web");
    expect(config.vault.url).toBe("http://vault");
    expect(config.zulip.adminUser).toBe("zadmin");
    expect(config.keycloak.adminPassword?.equals(new Secret("kpw"))).toBe(true);
  });

  test("an address is no domain", () => {
    for (const value of [
      "203.0.113.7",
      "203.0.113.7:7443",
      "2001:db8::1",
      "[2001:db8::1]",
      "[2001:db8::1]:7443",
      " 10.0.0.5 ",
      "",
    ]) {
      const path = file('domain = "work.example.com"\n');
      const config = Config.loadWith(path, env([["OMZ_DOMAIN", value]]));
      expect(config.domain, JSON.stringify(value)).toBeUndefined();
    }
    const withPort = file('domain = "10.0.0.5:7443"\n');
    expect(Config.loadWith(withPort, env([])).domain).toBeUndefined();
    const bare = file('domain = "10.0.0.5"\n');
    const config = Config.loadWith(bare, env([["OMZ_DOMAIN", "work.example.com"]]));
    expect(config.domain).toBe("work.example.com");
  });

  test("a domain keeps its text and whitespace is trimmed as Rust trims", () => {
    expect(Config.loadWith(file('domain = " a.example.com "\n'), env([])).domain).toBe(" a.example.com ");
    expect(Config.loadWith(file('domain = " "\n'), env([])).domain).toBeUndefined();
    expect(Config.loadWith(file('domain = "[[10.0.0.1]]"\n'), env([])).domain).toBeUndefined();
    expect(Config.loadWith(file('domain = "\\u0085x"\n'), env([])).domain).toBe("\u0085x");
    expect(Config.loadWith(file('domain = "\\u0085"\n'), env([])).domain).toBeUndefined();
    expect(Config.loadWith(file('domain = "\\uFEFF"\n'), env([])).domain).toBe("\uFEFF");
  });

  test("unset env keeps file values", () => {
    const path = file('domain = "a.example.com"\n[zulip]\nurl = "http://z"\n');
    const config = Config.loadWith(path, env([]));
    expect(config.domain).toBe("a.example.com");
    expect(config.zulip.url).toBe("http://z");
  });

  test("bad values are errors", () => {
    // The causes are smol-toml's and zod's errors; only the kind, path and message are kept from Rust.
    for (const text of ["listen = 7\n", "unknown_key = 1\n", "listen = [\n"]) {
      const path = file(text);
      const error = loadError(() => Config.load(path));
      expect(error.kind, text).toBe("parse");
      expect(error.path).toBe(path);
      expect(error.message).toBe(`invalid config file ${path}`);
      expect(error.cause).toBeInstanceOf(Error);
    }
    const empty = file("");
    const envError = loadError(() => Config.loadWith(empty, env([["OMZ_LISTEN", "nope"]])));
    expect(envError.kind).toBe("env");
    expect(envError.var).toBe("OMZ_LISTEN");
    expect(envError.message).toBe("invalid OMZ_LISTEN");
    expect((envError.cause as Error).message).toBe("invalid socket address syntax");
    const readError = loadError(() => Config.load(dir));
    expect(readError.kind).toBe("read");
    expect(readError.path).toBe(dir);
    expect(readError.message).toBe(`cannot read ${dir}`);
    expect(readError.cause).toBeDefined();
  });

  test("invalid UTF-8 is a read error and invalid TOML a parse error", () => {
    const binary = join(dir, "binary.toml");
    writeFileSync(binary, Uint8Array.of(0x64, 0x3d, 0xff, 0xfe));
    expect(loadError(() => Config.load(binary)).kind).toBe("read");
    expect(loadError(() => Config.load(file("listen = \n"))).kind).toBe("parse");
    expect(loadError(() => Config.load(file('domain = "a"\ndomain = "b"\n'))).kind).toBe("parse");
  });

  test("types are checked strictly, as serde does", () => {
    for (const text of [
      'listen = "1.2.3.4"\n',
      'listen = " 1.2.3.4:5"\n',
      'listen = "[::1]:65536"\n',
      "domain = 1979-05-27\n",
      "domain = true\n",
      'domain = "x"\n[[keycloak]]\n',
      'keycloak = "x"\n',
      'keycloak = ["u", 1]\n',
      "[keycloak]\nurl = 1\n",
      "[keycloak]\nother = 1\n",
      "[acme]\nother = 1\n",
      "[vault]\nadmin_password = 1\n",
      'runtime.node_address = "01.2.3.4"\n',
      'runtime.daemon_address = "host"\n',
      'runtime.access = "NodePort"\n',
      "runtime.access = {}\n",
      "runtime.access = { node_port = {}, cluster_ip = {} }\n",
      "runtime.access = { node_port = {a=1} }\n",
      "runtime.access = { node_port = [1] }\n",
      "runtime.access = { node_port = 1 }\n",
      "runtime.access = { bogus = {} }\n",
      'runtime.access = ["node_port"]\n',
      'bouncer = {listen = "1.2.3.4:5", url = 5}\n',
      'bouncer.listen = "1.2.3.4"\n',
      "services.internal_port = -1\n",
      "[services]\ninternal_port = 7580.0\n",
      "services.internal_port = 1e3\n",
      'services = ["x"]\n',
      "services = [70000]\n",
    ]) {
      expect(loadError(() => Config.load(file(text))).kind, text).toBe("parse");
    }
  });

  test("structs read from arrays and enums from tables, as serde does", () => {
    expect(Config.load(file("services = [7580]\n")).services.internalPort).toBe(7580);
    expect(Config.load(file("services = [7580, 1]\n")).services.internalPort).toBe(7580);
    expect(Config.load(file("services = []\n")).services.internalPort).toBe(7480);
    expect(Config.load(file("services = { internal_port = 0x1F }\n")).services.internalPort).toBe(31);
    const keycloak = Config.load(file('keycloak = ["u", "a"]\n')).keycloak;
    expect(keycloak.url).toBe("u");
    expect(keycloak.adminUser).toBe("a");
    expect(keycloak.adminPassword).toBeUndefined();
    const acme = Config.load(file('acme = ["d", "/c", "e", 1]\n')).acme;
    expect([acme.directory, acme.caRoot, acme.contact]).toEqual(["d", "/c", "e"]);
    const runtime = Config.load(file('runtime = ["/k", "ns", "node_port", "1.2.3.4"]\n')).runtime;
    expect(runtime.k3sConfigPath()).toBe("/k");
    expect(runtime.namespaceOrDefault()).toBe("ns");
    expect(runtime.access).toBe("node_port");
    expect(runtime.nodeAddress).toBe("1.2.3.4");
    expect(Config.load(file("runtime.access = { node_port = {} }\n")).runtime.access).toBe("node_port");
    expect(Config.load(file("runtime.access = { node_port = [] }\n")).runtime.access).toBe("node_port");
    expect(Config.load(file("[runtime.access]\nnode_port = {}\n")).runtime.access).toBe("node_port");
    expect(Config.load(file('listen = "1.2.3.4:0080"\n')).listen.toString()).toBe("1.2.3.4:80");
    expect(Config.load(file('listen = "[::1%3]:80"\n')).listen.toString()).toBe("[::1%3]:80");
    expect(Config.load(file('runtime.node_address = "0:0:0:0:0:ffff:102:304"\n')).runtime.nodeAddress).toBe(
      "::ffff:1.2.3.4",
    );
  });

  test("runtime and bouncer are read and overridden", () => {
    const path = file(`
            [runtime]
            k3s_config = "/srv/k3s.yaml"
            access = "node_port"
            node_address = "192.0.2.10"
            daemon_address = "192.0.2.5"
            pod_network = "10.244.0.0/16"
            storage_class = "local-path"
            k3s = "/usr/local/bin/k3s"
            keycloak_health_url = "http://192.0.2.10:30900/kc/health/ready"
            [bouncer]
            listen = "192.0.2.5:7445"
            url = "http://192.0.2.5:7445"
            `);
    const config = Config.loadWith(path, env([]));
    const runtime = config.runtime;
    expect(runtime.k3sConfigPath()).toBe("/srv/k3s.yaml");
    expect(runtime.access).toBe("node_port");
    expect(runtime.namespaceOrDefault()).toBe("omz");
    expect(runtime.nodeAddress).toBe(parseIpAddr("192.0.2.10") ?? "");
    expect(runtime.daemonAddress).toBe(parseIpAddr("192.0.2.5") ?? "");
    expect(runtime.podNetwork).toBe("10.244.0.0/16");
    expect(runtime.storageClass).toBe("local-path");
    expect(runtime.k3s).toBe("/usr/local/bin/k3s");
    expect(runtime.keycloakHealthUrl).toBe("http://192.0.2.10:30900/kc/health/ready");
    expect(config.bouncer.listen?.equals(SocketAddr.parse("192.0.2.5:7445") as SocketAddr)).toBe(true);
    expect(config.bouncer.url).toBe("http://192.0.2.5:7445");
  });

  test("the runtime has env overrides and defaults", () => {
    const path = file("[runtime]\n");
    const overridden = Config.loadWith(
      path,
      env([
        ["OMZ_K3S_CONFIG", "/k"],
        ["OMZ_NAMESPACE", "team"],
      ]),
    );
    expect(overridden.runtime.k3sConfigPath()).toBe("/k");
    expect(overridden.runtime.namespaceOrDefault()).toBe("team");
    const plain = Config.loadWith(path, env([]));
    expect(plain.runtime.k3sConfigPath()).toBe(K3S_CONFIG);
    expect(plain.runtime.namespaceOrDefault()).toBe("omz");
    expect(Config.default().runtime.access).toBe("cluster_ip");
  });

  test("the acme section is read and overridden", () => {
    const path = file('[acme]\ndirectory = "https://127.0.0.1:14000/dir"\nca_root = "/etc/pebble.pem"\n');
    const config = Config.loadWith(path, env([["OMZ_ACME_CONTACT", "ops@example.com"]]));
    expect(config.acme.directoryUrl()).toBe("https://127.0.0.1:14000/dir");
    expect(config.acme.caRoot).toBe("/etc/pebble.pem");
    expect(config.acme.contact).toBe("ops@example.com");
  });

  test("derived urls and addresses follow the runtime", () => {
    const config = Config.default();
    expect(config.keycloakHealthUrl()).toBe("http://127.0.0.1:9180/kc/health/ready");
    expect(KEYCLOAK_HEALTH_URL).toBe("http://127.0.0.1:9180/kc/health/ready");
    expect(config.bouncerUrl()).toBe("http://host.containers.internal:7445");
    expect(`http://${DAEMON_HOST}:${BOUNCER_PORT}`).toBe(config.bouncerUrl());
    expect(config.runtime.podNetworkOrDefault()).toBe("10.42.0.0/16");
    expect(config.bouncerListen().toString()).toBe("0.0.0.0:7445");
    config.runtime.daemonAddress = parseIpAddr("192.0.2.5") ?? undefined;
    expect(config.bouncerListen().toString()).toBe("192.0.2.5:7445");
    config.runtime.daemonAddress = parseIpAddr("2001:db8::5") ?? undefined;
    expect(config.bouncerListen().toString()).toBe("[2001:db8::5]:7445");
    config.runtime.podNetwork = "10.244.0.0/16";
    expect(config.runtime.podNetworkOrDefault()).toBe("10.244.0.0/16");
    config.runtime.keycloakHealthUrl = "http://kc/health";
    expect(config.keycloakHealthUrl()).toBe("http://kc/health");
    config.bouncer.listen = SocketAddr.parse("127.0.0.1:9") ?? undefined;
    config.bouncer.url = "http://bouncer:9";
    expect(config.bouncerListen().toString()).toBe("127.0.0.1:9");
    expect(config.bouncerUrl()).toBe("http://bouncer:9");
  });

  test("the internal port is 7480 unless services says otherwise", () => {
    expect(Config.default().services.internalPort).toBe(7480);
    expect(Config.load(file("[services]\n")).services.internalPort).toBe(7480);
    expect(Config.load(file("[services]\ninternal_port = 7580\n")).services.internalPort).toBe(7580);
    for (const text of ["[services]\ninternal_port = 70000\n", "[services]\nport = 1\n"]) {
      expect(loadError(() => Config.load(file(text))).kind, text).toBe("parse");
    }
  });

  test("a bad runtime is an error", () => {
    for (const text of ['[runtime]\nkind = "k3s"\n', "[runtime]\nzone = 1\n", "[bouncer]\nport = 1\n"]) {
      expect(loadError(() => Config.load(file(text))).kind, text).toBe("parse");
    }
  });

  test("secrets stay out of debug output", () => {
    const config = Config.loadWith("/nonexistent", env([["OMZ_DATABASE_URL", "postgres://u:hunter2@db/omz"]]));
    const debug = Bun.inspect(config);
    expect(debug).not.toContain("hunter2");
    expect(debug).toContain("Secret(***)");
    expect(JSON.stringify(config)).not.toContain("hunter2");
    expect(JSON.stringify(config)).toContain('"databaseUrl":"Secret(***)"');
    expect(String(config.databaseUrl)).toBe("Secret(***)");
    expect(config.databaseUrl?.expose()).toBe("postgres://u:hunter2@db/omz");
  });

  test("clone is deep", () => {
    const config = Config.loadWith("/nonexistent", env([["OMZ_KEYCLOAK_URL", "http://kc"]]));
    const copy = config.clone();
    expect(copy).toEqual(config);
    expect(copy).toBeInstanceOf(Config);
    copy.keycloak.url = "http://other";
    copy.runtime.namespace = "other";
    copy.acme.contact = "x@example.com";
    copy.services.internalPort = 1;
    expect(config.keycloak.url).toBe("http://kc");
    expect(config.runtime.namespace).toBeUndefined();
    expect(config.acme.contact).toBeUndefined();
    expect(config.services.internalPort).toBe(7480);
    expect(copy.runtime.namespaceOrDefault()).toBe("other");
  });
});
