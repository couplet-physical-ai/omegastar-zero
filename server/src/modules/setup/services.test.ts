import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config, HttpClient, K3S_CONFIG, Secret } from "../../core/index.ts";
import { K3s, Probe, RuntimeError, type ServiceSpec, ServiceSpec as Spec } from "../../lib/runtime/index.ts";
import { Dsn } from "./database.ts";
import { SetupError } from "./error.ts";
import { Secrets } from "./serverfile.ts";
import {
  Bundled,
  chat,
  keycloak,
  Placement,
  Public,
  type ServiceEnv,
  shapes,
  vaultwarden,
  waitHealthy,
} from "./services.ts";

function secretsOf(zulipKey: string, rabbitmq: string, redis: string, memcached: string): Secrets {
  return new Secrets(zulipKey, rabbitmq, redis, memcached);
}

function env(domain: string | undefined): ServiceEnv {
  return {
    dsn: Dsn.parse("postgres://omz:p%40ss@10.0.0.9:5432/omz"),
    secrets: secretsOf("zkey", "rabbit", "redis", "memc"),
    keycloakAdmin: new Secret("kcpw"),
    vaultToken: new Secret("vwtoken"),
    public: Public.new(domain, "203.0.113.7", 7443),
    push: [
      ["SETTING_ZULIP_SERVICES_URL", "http://host.containers.internal:7445"],
      ["SECRETS_zulip_org_key", "orgkey"],
    ],
  };
}

const MANIFEST_HEADER = `# What the server applies on K3s, in the namespace omz, rendered from the service specs.
# The server applies these itself with \`k3s kubectl apply --server-side\`; see docs/k3s.md.
# Values in angle brackets stand for the secrets setup makes, which the server sends base64-encoded
# under \`data\`; 192.0.2.10 stands for the daemon's address.
# After changing a spec or an image, from server/: OMZ_WRITE_MANIFESTS=1 bun test src/modules/setup/services.test.ts
`;

const secret = (name: string) => `<${name}>`;

function placeholderEnv(): ServiceEnv {
  return {
    dsn: Dsn.parse("postgres://omz:%3Cdatabase-password%3E@db.example.com:5432/omz"),
    secrets: secretsOf(
      secret("zulip-secret-key"),
      secret("rabbitmq-password"),
      secret("redis-password"),
      secret("memcached-password"),
    ),
    keycloakAdmin: new Secret(secret("keycloak-admin-password")),
    vaultToken: new Secret(secret("vaultwarden-admin-token")),
    public: Public.new(undefined, "203.0.113.7", 7443),
    push: [
      ["SETTING_ZULIP_SERVICES_URL", "http://host.containers.internal:7445"],
      ["no_proxy", "host.containers.internal:7445"],
      ["NO_PROXY", "host.containers.internal:7445"],
      ["SETTING_ZULIP_SERVICE_PUSH_NOTIFICATIONS", "True"],
      ["SETTING_ZULIP_SERVICE_SUBMIT_USAGE_STATISTICS", "False"],
      ["SECRETS_zulip_org_id", secret("bouncer-org-id")],
      ["SECRETS_zulip_org_key", secret("bouncer-org-key")],
    ],
  };
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/// A `serde_json::Value`: its objects keep their keys sorted.
function sorted(value: Json): Json {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value).toSorted()) out[key] = sorted(value[key] as Json);
    return out;
  }
  return value;
}

/// Secrets as `stringData`, so the placeholders read as themselves.
function readable(item: Json): Json {
  const copy = JSON.parse(JSON.stringify(item)) as { [key: string]: Json };
  const data = copy["data"];
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    delete copy["data"];
    const plain: { [key: string]: Json } = {};
    for (const [key, value] of Object.entries(data)) {
      plain[key] = Buffer.from(String(value), "base64").toString("utf8");
    }
    copy["stringData"] = plain;
  }
  return sorted(copy);
}

function renderedManifests(): string {
  const config = k3s("192.0.2.10");
  const cluster = new K3s({
    program: "k3s",
    config: K3S_CONFIG,
    namespace: "omz",
    access: "cluster_ip",
    nodeAddress: "127.0.0.1",
    storageClass: undefined,
  });
  const environment = placeholderEnv();
  const items: Json[] = [cluster.namespaceManifest() as Json];
  for (const service of Bundled.ALL) {
    const spec = service.spec(environment, config);
    items.push(...(cluster.manifests(spec, Spec.fingerprint(spec)) as Json[]));
  }
  let text = MANIFEST_HEADER;
  for (const item of items) {
    text += "---\n";
    text += JSON.stringify(readable(item), null, 2);
    text += "\n";
  }
  return text;
}

function k3s(daemon: string | undefined): Config {
  const config = Config.default();
  config.runtime.daemonAddress = daemon;
  return config;
}

function placed(): Placement {
  return Placement.new(Config.default());
}

function envOf(spec: ServiceSpec, index: number, key: string): string | undefined {
  const container = spec.containers[index];
  if (container === undefined) return undefined;
  const plain = container.env.find(([name]) => name === key);
  if (plain !== undefined) return plain[1];
  const hidden = container.secretEnv.find(([name]) => name === key);
  return hidden === undefined ? undefined : `secret:${hidden[1].expose()}`;
}

describe("services", () => {
  /// `deploy/k3s/omzero.yaml` is what the server applies; JSON documents are YAML too.
  test("the manifests in deploy are what the server applies", () => {
    const path = join(import.meta.dir, "../../../../deploy/k3s/omzero.yaml");
    const rendered = renderedManifests();
    if (process.env["OMZ_WRITE_MANIFESTS"] !== undefined) writeFileSync(path, rendered);
    expect(existsSync(path)).toBe(true);
    const checkedIn = readFileSync(path, "utf8");
    expect(checkedIn === rendered).toBe(true);
  });

  test("public address by ip or domain", () => {
    const ip = Public.new(undefined, "203.0.113.7", 7443);
    expect(ip.baseUrl).toBe("https://203.0.113.7:7443");
    expect(ip.host).toBe("203.0.113.7:7443");
    const v6 = Public.new(undefined, "2001:db8::1", 7443);
    expect(v6.host).toBe("[2001:db8::1]:7443");
    const domain = Public.new("work.example.com", "203.0.113.7", 7443);
    expect(domain.baseUrl).toBe("https://work.example.com");
    expect(domain.host).toBe("work.example.com");
  });

  test("placement follows the cluster", () => {
    const at = placed();
    expect({ bind: at.bind, proxies: at.proxies, daemon: at.daemon }).toEqual({
      bind: "0.0.0.0",
      proxies: "127.0.0.1,10.42.0.0/16",
      daemon: undefined,
    });
    const onK3s = Placement.new(k3s("192.0.2.5"));
    expect(onK3s.bind).toBe("0.0.0.0");
    expect(onK3s.proxies).toBe("127.0.0.1,10.42.0.0/16,192.0.2.5");
    expect(onK3s.daemon).toBe("192.0.2.5");
    const custom = k3s(undefined);
    custom.runtime.podNetwork = "10.244.0.0/16";
    expect(Placement.new(custom).proxies).toBe("127.0.0.1,10.244.0.0/16");
  });

  test("keycloak keeps its secrets out of the plain environment", () => {
    const spec = keycloak(env(undefined), placed());
    expect(spec.name).toBe("omz-keycloak");
    const container = spec.containers[0]!;
    expect(container.name).toBe("keycloak");
    expect(container.image).toBe("quay.io/keycloak/keycloak:26.8.2");
    expect(container.args).toEqual(["start"]);
    expect(container.memoryMib).toBe(2048);
    for (const [key, value] of [
      ["KC_DB_URL", "jdbc:postgresql://10.0.0.9:5432/omz"],
      ["KC_DB_USERNAME", "omz"],
      ["KC_DB_PASSWORD", "secret:p@ss"],
      ["KC_DB_SCHEMA", "keycloak"],
      ["KC_HTTP_HOST", "0.0.0.0"],
      ["KC_HTTP_RELATIVE_PATH", "/kc"],
      ["KC_BOOTSTRAP_ADMIN_PASSWORD", "secret:kcpw"],
    ] as const) {
      expect([key, envOf(spec, 0, key)]).toEqual([key, value]);
    }
    expect(container.readiness).toEqual(Probe.Http({ port: 9180, path: "/kc/health/ready" }));
    const ports = spec.ports.map((port) => [port.name, port.port]);
    expect(ports).toEqual([
      ["http", 8180],
      ["management", 9180],
    ]);
    const onK3s = keycloak(env(undefined), Placement.new(k3s(undefined)));
    expect(envOf(onK3s, 0, "KC_HTTP_HOST")).toBe("0.0.0.0");
  });

  test("vaultwarden serves under the public vault path", () => {
    const spec = vaultwarden(env(undefined), placed());
    expect(spec.name).toBe("omz-vaultwarden");
    for (const [key, value] of [
      ["DOMAIN", "https://203.0.113.7:7443/vault"],
      ["ADMIN_TOKEN", "secret:vwtoken"],
      ["DATABASE_URL", "secret:postgresql://omz:p%40ss@10.0.0.9:5432/omz?options=-c%20search_path%3Dvault"],
      ["ROCKET_ADDRESS", "0.0.0.0"],
      ["ROCKET_PORT", "8280"],
    ] as const) {
      expect([key, envOf(spec, 0, key)]).toEqual([key, value]);
    }
    const container = spec.containers[0]!;
    expect(container.image).toBe("docker.io/vaultwarden/server:1.37.5");
    expect(container.mounts[0]!.volume).toBe("omz-vault-data");
    expect(container.mounts[0]!.path).toBe("/data");
    expect(spec.volumes[0]!.name).toBe("omz-vault-data");
    expect(spec.volumes[0]!.sizeGib).toBe(5);
    expect(container.memoryMib).toBe(512);
    expect(container.readiness).toEqual(Probe.Http({ port: 8280, path: "/vault/alive" }));
    const domain = vaultwarden(env("work.example.com"), placed());
    expect(envOf(domain, 0, "DOMAIN")).toBe("https://work.example.com/vault");
    const onK3s = vaultwarden(env(undefined), Placement.new(k3s(undefined)));
    expect(envOf(onK3s, 0, "ROCKET_ADDRESS")).toBe("0.0.0.0");
  });

  test("the caches get their passwords as secrets", () => {
    const spec = chat(env(undefined), placed());
    expect(envOf(spec, 0, "REDIS_PASSWORD")).toBe("secret:redis");
    expect(envOf(spec, 1, "MEMCACHED_PASSWORD")).toBe("secret:memc");
    expect(envOf(spec, 2, "RABBITMQ_DEFAULT_PASS")).toBe("secret:rabbit");
  });

  test("the chat pod shares secrets with its caches", () => {
    const spec = chat(env(undefined), placed());
    expect(spec.name).toBe("omz-chat");
    expect(spec.hostname).toBe("omz-chat");
    expect(spec.hostAliases.length).toBe(0);
    expect(spec.containers.map((c) => c.name)).toEqual(["zulip-redis", "zulip-memcached", "zulip-rabbitmq", "zulip"]);
    expect(spec.ports[0]!.port).toBe(80);
    for (const [key, value] of [
      ["SETTING_EXTERNAL_HOST", "203.0.113.7:7443"],
      ["DB_HOST", "10.0.0.9"],
      ["DB_HOST_PORT", "5432"],
      ["SECRETS_postgres_password", "secret:p@ss"],
      ["SECRETS_redis_password", "secret:redis"],
      ["SECRETS_rabbitmq_password", "secret:rabbit"],
      ["SECRETS_memcached_password", "secret:memc"],
      ["SECRETS_secret_key", "secret:zkey"],
      ["SECRETS_zulip_org_key", "secret:orgkey"],
      ["PGOPTIONS", "-c search_path=zulip,public"],
      ["REMOTE_POSTGRES_SSLMODE", "prefer"],
      ["AUTO_BACKUP_ENABLED", "False"],
      ["LOADBALANCER_IPS", "127.0.0.1,10.42.0.0/16"],
      ["SETTING_ZULIP_SERVICES_URL", "http://host.containers.internal:7445"],
    ] as const) {
      expect([key, envOf(spec, 3, key)]).toEqual([key, value]);
    }
    const zulip = spec.containers[3]!;
    expect(zulip.readiness).toEqual(Probe.Tcp({ port: 80 }));
    expect(zulip.mounts[0]!.volume).toBe("omz-zulip-data");
    expect(spec.volumes[0]!.sizeGib).toBe(20);
    const domain = chat(env("work.example.com"), placed());
    expect(envOf(domain, 3, "SETTING_EXTERNAL_HOST")).toBe("work.example.com");
  });

  test("on k3s the chat pod reaches the daemon by a host alias", () => {
    const spec = chat(env(undefined), Placement.new(k3s("192.0.2.5")));
    expect(spec.hostAliases.length).toBe(1);
    expect(spec.hostAliases[0]!.ip).toBe("192.0.2.5");
    expect(spec.hostAliases[0]!.hostnames).toEqual(["host.containers.internal"]);
    expect(envOf(spec, 3, "LOADBALANCER_IPS")).toBe("127.0.0.1,10.42.0.0/16,192.0.2.5");
  });

  test("health urls follow the configured service urls", () => {
    const config = Config.default();
    expect(Bundled.Keycloak.healthUrl(config)).toBe("http://127.0.0.1:9180/kc/health/ready");
    expect(Bundled.Vaultwarden.healthUrl(config)).toBe("http://127.0.0.1:8280/vault/alive");
    expect(Bundled.Zulip.healthUrl(config)).toBe("http://127.0.0.1:8380/health");
    config.vault.url = "http://10.43.0.7:8280/vault/";
    config.zulip.url = "http://10.43.0.8";
    config.runtime.keycloakHealthUrl = "http://10.43.0.6:9180/kc/health/ready";
    expect(Bundled.Vaultwarden.healthUrl(config)).toBe("http://10.43.0.7:8280/vault/alive");
    expect(Bundled.Zulip.healthUrl(config)).toBe("http://10.43.0.8/health");
    expect(Bundled.Keycloak.healthUrl(config)).toBe("http://10.43.0.6:9180/kc/health/ready");
  });

  test("only zulip needs a host it knows for its health check", () => {
    expect(Bundled.Zulip.healthHost()).toBe("localhost");
    expect(Bundled.Keycloak.healthHost()).toBeUndefined();
    expect(Bundled.Vaultwarden.healthHost()).toBeUndefined();
  });

  test("services are found by their api ids", () => {
    expect(Bundled.ALL.map((service) => service.id())).toEqual(["keycloak", "vaultwarden", "zulip"]);
    for (const service of Bundled.ALL) {
      expect(Bundled.fromId(service.id())).toBe(service);
    }
    expect(Bundled.fromId("chat")).toBeUndefined();
  });

  test("every service names its spec and log container", () => {
    const config = Config.default();
    expect(Bundled.ALL.map((service) => service.name())).toEqual(["Keycloak", "Vaultwarden", "Zulip"]);
    for (const service of Bundled.ALL) {
      const spec = service.spec(env(undefined), config);
      const target = service.target();
      expect(spec.name).toBe(target.service);
      expect(spec.containers.some((c) => c.name === target.container)).toBe(true);
    }
    for (const [service, shape] of shapes()) {
      const spec = service.spec(env(undefined), config);
      expect(shape.name).toBe(spec.name);
      expect(shape.ports).toEqual(spec.ports);
      expect(shape.hostname).toBe(spec.hostname);
      const skeleton = shape.containers.map((c) => [c.name, c.image]);
      const full = spec.containers.map((c) => [c.name, c.image]);
      expect(skeleton).toEqual(full);
      expect(shape.containers[0]!.env.length).toBe(0);
    }
  });
});

/// A chat pod at revision 2 whose containers have `statuses`, as `kubectl get pod -l … -o json` prints it.
function chatPods(statuses: unknown[]): unknown {
  return {
    kind: "List",
    items: [
      {
        metadata: { name: "omz-chat-5d4-x", labels: { "pod-template-hash": "5d4" } },
        spec: { containers: [{ name: "zulip", resources: { limits: { memory: "4096Mi" } } }] },
        status: { phase: "Running", conditions: [{ type: "Ready", status: "False" }], containerStatuses: statuses },
      },
    ],
  };
}

/// A `k3s` that answers the rollout reads of `omz-chat` from files in `dir`.
/// It logs every call's arguments to `dir/argv.log`.
/// The Deployment rolls out revision 2, with no pod ready yet.
function rolloutK3s(dir: string, pods: unknown): string {
  const answers: Record<string, unknown> = {
    deployment: {
      metadata: { name: "omz-chat", generation: 2, annotations: { "deployment.kubernetes.io/revision": "2" } },
      spec: { replicas: 1 },
      status: { observedGeneration: 2, replicas: 1, updatedReplicas: 1 },
    },
    replicaset: {
      kind: "List",
      items: [{ metadata: { annotations: { "deployment.kubernetes.io/revision": "2" }, labels: { "pod-template-hash": "5d4" } } }],
    },
    pod: pods,
    endpointslice: { kind: "List", items: [] },
  };
  for (const [kind, answer] of Object.entries(answers)) writeFileSync(join(dir, `${kind}.json`), JSON.stringify(answer));
  const program = join(dir, "k3s");
  writeFileSync(
    program,
    `#!/bin/sh\necho "$*" >> '${dir}/argv.log'\ncase "$*" in\n  *"get --kubeconfig"*) ;;\n  *) echo the last lines; exit 0 ;;\nesac\n` +
      `for word in "$@"; do test -e '${dir}'/"$word".json && cat '${dir}'/"$word".json; done\nexit 0\n`,
    { mode: 0o755 },
  );
  return program;
}

function scripted(program: string): Config {
  const config = Config.default();
  config.runtime.k3s = program;
  config.runtime.namespace = "team";
  return config;
}

describe("health waits", () => {
  test("a pod that keeps stopping fails the wait at once, naming the container", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-wait-"));
    try {
      const crashing = {
        name: "zulip-rabbitmq",
        image: "docker.io/library/rabbitmq:4.1.8",
        restartCount: 4,
        state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 1m20s" } },
        lastState: { terminated: { reason: "Error", exitCode: 1 } },
      };
      const config = scripted(rolloutK3s(dir, chatPods([crashing])));
      const started = performance.now();
      const failed = await waitHealthy(new HttpClient(), config, Bundled.Zulip).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(failed).toBeInstanceOf(SetupError);
      const variant = (failed as SetupError).variant;
      expect(variant.kind).toBe("Runtime");
      const source = variant.kind === "Runtime" ? variant.source : undefined;
      expect(source).toBeInstanceOf(RuntimeError);
      expect(source?.variant).toMatchObject({ kind: "Failing", service: "Zulip", reason: "CrashLoop" });
      // The log lines come from the container at fault.
      const calls = readFileSync(join(dir, "argv.log"), "utf8").split("\n");
      expect(calls.some((line) => line.startsWith("kubectl logs") && line.includes("-c zulip-rabbitmq"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the wait tells what the pod waits for, and stops when its signal aborts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-wait-"));
    try {
      const creating = {
        name: "zulip",
        image: "docker.io/zulip/docker-zulip:11.6-0",
        restartCount: 0,
        state: { waiting: { reason: "ContainerCreating" } },
      };
      const config = scripted(rolloutK3s(dir, chatPods([creating])));
      const controller = new AbortController();
      const reason = new Error("the request went away");
      const heard: string[] = [];
      const progress = (detail: string): void => {
        heard.push(detail);
        controller.abort(reason);
      };
      const waited = await waitHealthy(new HttpClient(), config, Bundled.Zulip, { signal: controller.signal, progress }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(waited).toBe(reason);
      expect(heard).toHaveLength(1);
      expect(heard[0]).toContain("ContainerCreating");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
