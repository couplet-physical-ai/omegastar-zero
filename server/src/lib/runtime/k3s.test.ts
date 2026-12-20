import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Secret } from "../../core/index.ts";
import { Output } from "./command.ts";
import { RuntimeError } from "./error.ts";
import {
  claim,
  deployment,
  execCommand,
  type FoundDeployment,
  health,
  K3s,
  keep,
  namespace,
  parseOptional,
  parseService,
  pulledState,
  secret,
  service,
  serviceEndpoints,
} from "./k3s.ts";
import { Health, ImageState, Policy } from "./runtime.ts";
import { Container, type ServiceSpec, type Target } from "./spec.ts";

/// Indexes into a manifest like `serde_json::Value`'s `[]`.
function at(value: unknown, ...path: (string | number)[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    current = current === null || typeof current !== "object" ? undefined : (current as Record<string, unknown>)[key];
  }
  return current;
}

function has(value: unknown, key: string): boolean {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key);
}

function chat(): ServiceSpec {
  const app = new Container("chat", "registry.example/chat:1");
  app.args = ["app:run"];
  app.env = [["MODE", "x"]];
  app.secretEnv = [["KEY", new Secret("k3y")]];
  app.mounts = [{ volume: "omz-chat-data", path: "/data" }];
  app.readiness = { kind: "Tcp", port: 80 };
  app.memoryMib = 4096;
  const cache = new Container("chat-cache", "registry.example/cache:1");
  cache.secretEnv = [["KEY", new Secret("other")]];
  cache.readiness = { kind: "Http", port: 8080, path: "/ready" };
  return {
    name: "omz-chat",
    hostname: "omz-chat",
    containers: [app, cache],
    ports: [{ name: "http", port: 80 }],
    volumes: [{ name: "omz-chat-data", sizeGib: 20 }],
    hostAliases: [{ ip: "192.0.2.5", hostnames: ["host.containers.internal"] }],
  };
}

function backend(access: "cluster_ip" | "node_port"): K3s {
  return new K3s({
    program: "k3s",
    config: "/etc/k.yaml",
    namespace: "team",
    access,
    nodeAddress: "192.0.2.10",
    storageClass: "local-path",
  });
}

function found(text: string): FoundDeployment {
  const read = parseOptional(text, "k3s kubectl get");
  if (read === undefined) {
    throw new Error("nothing read");
  }
  return read;
}

function out(code: number): Output {
  return new Output({ code, stdout: new Uint8Array(), stderr: new TextEncoder().encode("permission denied") });
}

const READY = `{"metadata":{"annotations":{"omzero.io/spec":"fp"}},"spec":{"replicas":1},"status":{"readyReplicas":1}}`;
const STARTING = `{"metadata":{},"spec":{"replicas":1},"status":{}}`;
const STOPPED = `{"metadata":{"annotations":{"omzero.io/spec":"fp"}},"spec":{"replicas":0},"status":{}}`;

describe("k3s", () => {
  test("host ports take the same port on the node", () => {
    const spec = chat();
    const media = new Container("media", "registry.example/media:1");
    media.hostPorts = [
      { port: 10000, protocol: "udp" },
      { port: 3478, protocol: "tcp" },
    ];
    spec.containers.push(media);
    const made = deployment(spec, "fp", "team");
    const pod = at(made, "spec", "template", "spec");
    expect(at(pod, "containers", 2, "ports")).toEqual([
      { containerPort: 10000, hostPort: 10000, protocol: "UDP" },
      { containerPort: 3478, hostPort: 3478, protocol: "TCP" },
    ]);
    expect(has(at(pod, "containers", 0), "ports")).toBe(false);
  });

  test("the deployment keeps entrypoints and one copy", () => {
    const made = deployment(chat(), "fp", "team");
    expect(at(made, "metadata", "name")).toBe("omz-chat");
    expect(at(made, "metadata", "namespace")).toBe("team");
    expect(at(made, "metadata", "annotations", "omzero.io/spec")).toBe("fp");
    const spec = at(made, "spec");
    expect(at(spec, "replicas")).toBe(1);
    expect(at(spec, "strategy", "type")).toBe("Recreate");
    expect(at(spec, "selector", "matchLabels", "omzero.io/service")).toBe("omz-chat");
    const template = at(spec, "template");
    expect(at(template, "metadata", "labels", "omzero.io/service")).toBe("omz-chat");
    expect(at(template, "metadata", "labels", "omzero.io/managed-by")).toBe("omzero");
    expect(at(template, "metadata", "annotations", "omzero.io/spec")).toBe("fp");
    const pod = at(template, "spec");
    expect(at(pod, "enableServiceLinks")).toBe(false);
    expect(at(pod, "hostname")).toBe("omz-chat");
    expect(at(pod, "hostAliases")).toEqual([{ ip: "192.0.2.5", hostnames: ["host.containers.internal"] }]);
    expect(at(pod, "volumes")).toEqual([
      { name: "omz-chat-data", persistentVolumeClaim: { claimName: "omz-chat-data" } },
    ]);
    expect(JSON.stringify(made)).not.toContain("k3y");
  });

  test("containers keep their entrypoint and read secrets from the secret", () => {
    const made = deployment(chat(), "fp", "team");
    const pod = at(made, "spec", "template", "spec");
    const app = at(pod, "containers", 0);
    expect(at(app, "name")).toBe("chat");
    expect(at(app, "image")).toBe("registry.example/chat:1");
    expect(at(app, "imagePullPolicy")).toBe("IfNotPresent");
    expect(at(app, "args")).toEqual(["app:run"]);
    expect(has(app, "command")).toBe(false);
    expect(at(app, "env")).toEqual([
      { name: "MODE", value: "x" },
      { name: "KEY", valueFrom: { secretKeyRef: { name: "omz-chat-env", key: "chat.KEY" } } },
    ]);
    expect(at(app, "volumeMounts")).toEqual([{ name: "omz-chat-data", mountPath: "/data" }]);
    expect(at(app, "readinessProbe")).toEqual({
      tcpSocket: { port: 80 },
      periodSeconds: 5,
      timeoutSeconds: 3,
      failureThreshold: 3,
    });
    expect(at(app, "resources")).toEqual({ limits: { memory: "4096Mi" }, requests: { memory: "1024Mi" } });
    const cache = at(pod, "containers", 1);
    expect(at(cache, "readinessProbe", "httpGet")).toEqual({ path: "/ready", port: 8080 });
    for (const missing of ["args", "volumeMounts", "resources"]) {
      expect(has(cache, missing)).toBe(false);
    }
  });

  test("a bare service has no optional fields", () => {
    const spec = chat();
    spec.hostname = undefined;
    spec.hostAliases = [];
    spec.volumes = [];
    spec.ports = [];
    spec.containers = [new Container("one", "registry.example/one:1")];
    let made = deployment(spec, "fp", "team");
    const pod = at(made, "spec", "template", "spec");
    for (const missing of ["hostname", "hostAliases", "volumes"]) {
      expect(has(pod, missing)).toBe(false);
    }
    expect(has(at(pod, "containers", 0), "env")).toBe(false);
    expect(secret(spec, "team")).toBeUndefined();
    expect(service(spec, "team", "cluster_ip")).toBeUndefined();
    const tiny = new Container("tiny", "registry.example/tiny:1");
    tiny.memoryMib = 2;
    spec.containers = [tiny];
    made = deployment(spec, "fp", "team");
    expect(at(made, "spec", "template", "spec", "containers", 0, "resources", "requests", "memory")).toBe("1Mi");
  });

  test("secrets are keyed by container and encoded", () => {
    const made = secret(chat(), "team");
    expect(at(made, "kind")).toBe("Secret");
    expect(at(made, "metadata", "name")).toBe("omz-chat-env");
    expect(at(made, "metadata", "namespace")).toBe("team");
    expect(at(made, "metadata", "labels", "omzero.io/service")).toBe("omz-chat");
    expect(at(made, "type")).toBe("Opaque");
    expect(at(made, "data")).toEqual({ "chat.KEY": "azN5", "chat-cache.KEY": "b3RoZXI=" });
  });

  test("claims and services follow the settings", () => {
    const withClass = claim("omz-chat-data", 20, "team", "local-path");
    expect(at(withClass, "kind")).toBe("PersistentVolumeClaim");
    expect(at(withClass, "spec")).toEqual({
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "20Gi" } },
      storageClassName: "local-path",
    });
    expect(has(at(claim("x", 1, "team", undefined), "spec"), "storageClassName")).toBe(false);
    const cluster = service(chat(), "team", "cluster_ip");
    expect(at(cluster, "spec", "type")).toBe("ClusterIP");
    expect(at(cluster, "spec", "selector")).toEqual({ "omzero.io/service": "omz-chat" });
    expect(at(cluster, "spec", "ports")).toEqual([{ name: "http", port: 80, targetPort: 80, protocol: "TCP" }]);
    const node = service(chat(), "team", "node_port");
    expect(at(node, "spec", "type")).toBe("NodePort");
  });

  test("manifests list secret, claims, service then deployment", () => {
    const kinds = backend("cluster_ip")
      .manifests(chat(), "fp")
      .map((item) => at(item, "kind"));
    expect(kinds).toEqual(["Secret", "PersistentVolumeClaim", "Service", "Deployment"]);
    const items = backend("cluster_ip").manifests(chat(), "fp");
    expect(at(items[1], "spec", "storageClassName")).toBe("local-path");
    const own = backend("cluster_ip").namespaceManifest();
    expect(at(own, "kind")).toBe("Namespace");
    expect(at(own, "metadata", "name")).toBe("team");
  });

  test("commands name the cluster and namespace after the subcommand", () => {
    const k3s = backend("cluster_ip");
    expect(k3s.namespace).toBe("team");
    expect(k3s.namespaceName()).toBe("team");
    expect(k3s.command("get", ["deployment", "x"])).toEqual([
      "kubectl",
      "get",
      "--kubeconfig",
      "/etc/k.yaml",
      "--namespace",
      "team",
      "deployment",
      "x",
    ]);
    const target: Target = { service: "omz-chat", container: "chat" };
    expect(execCommand(target, new TextEncoder().encode("x"))).toEqual([
      "-i",
      "deployment/omz-chat",
      "-c",
      "chat",
      "--",
    ]);
    expect(execCommand(target, undefined)).toEqual(["deployment/omz-chat", "-c", "chat", "--"]);
    expect(k3s.clusterCommand(["get", "namespace"])).toEqual([
      "kubectl",
      "get",
      "namespace",
      "--kubeconfig",
      "/etc/k.yaml",
    ]);
    expect(at(namespace("team"), "metadata", "name")).toBe("team");
    expect(at(namespace("team"), "kind")).toBe("Namespace");
  });

  test("deployments read back into health and keep decisions", () => {
    expect(parseOptional("  ", "k3s kubectl get")).toBeUndefined();
    expect(() => parseOptional("{", "k3s kubectl get")).toThrow(RuntimeError);
    const ready = found(READY);
    const starting = found(STARTING);
    const stopped = found(STOPPED);
    expect(health(undefined)).toBe(Health.Missing);
    expect(health(ready)).toBe(Health.Ready);
    expect(health(starting)).toBe(Health.Starting);
    expect(health(stopped)).toBe(Health.Stopped);
  });

  test("only a running deployment with the same spec is kept", () => {
    const ready = found(READY);
    const starting = found(STARTING);
    const stopped = found(STOPPED);
    expect(keep(undefined, "fp", Policy.IfStopped)).toBe(false);
    expect(keep(ready, "fp", Policy.IfStopped)).toBe(true);
    expect(keep(starting, "fp", Policy.IfStopped)).toBe(true);
    expect(keep(stopped, "fp", Policy.IfStopped)).toBe(false);
    expect(keep(ready, "fp", Policy.IfChanged)).toBe(true);
    expect(keep(ready, "other", Policy.IfChanged)).toBe(false);
    expect(keep(starting, "fp", Policy.IfChanged)).toBe(false);
    expect(keep(stopped, "fp", Policy.IfChanged)).toBe(false);
    expect(keep(ready, "fp", Policy.Always)).toBe(false);
  });

  test("only a successful pull counts as pulled", () => {
    expect(pulledState("i:1", out(0))).toBe(ImageState.Pulled);
    expect(pulledState("i:1", out(1))).toBe(ImageState.ByCluster);
    const timeout = new RuntimeError({ kind: "Timeout", command: "k3s crictl pull", seconds: 1 });
    expect(pulledState("i:1", timeout)).toBe(ImageState.ByCluster);
  });

  test("services give cluster or node endpoints", () => {
    const read = parseService(
      JSON.stringify({
        spec: {
          clusterIP: "10.43.0.12",
          ports: [
            { name: "http", port: 80, nodePort: 30080 },
            { name: "admin", port: 9000, nodePort: 30900 },
          ],
        },
      }),
    );
    const node = "192.0.2.10";
    const cluster = serviceEndpoints(read, "omz-chat", "cluster_ip", node);
    expect(cluster.map((e) => [e.name, e.addr.toString()])).toEqual([
      ["http", "10.43.0.12:80"],
      ["admin", "10.43.0.12:9000"],
    ]);
    const nodes = serviceEndpoints(read, "omz-chat", "node_port", node);
    expect(nodes.map((e) => e.addr.toString())).toEqual(["192.0.2.10:30080", "192.0.2.10:30900"]);
    const bare = parseService(JSON.stringify({ spec: { clusterIP: "None", ports: [{ name: "http", port: 80 }] } }));
    expect(() => serviceEndpoints(bare, "omz-chat", "cluster_ip", node)).toThrow(RuntimeError);
    expect(() => serviceEndpoints(bare, "omz-chat", "node_port", node)).toThrow(RuntimeError);
  });
  test("an abort during ensure kills the running command and starts no other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const log = join(dir, "argv.log");
      const program = join(dir, "k3s");
      // Logs its pid and arguments, then hangs as a slow `kubectl` would.
      writeFileSync(program, `#!/bin/sh\necho "$$ $*" >> '${log}'\nexec sleep 30\n`, { mode: 0o755 });
      const k3s = new K3s({
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      const lines = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : []);
      const controller = new AbortController();
      const reason = new Error("the request went away");
      const pending = k3s.ensure(chat(), Policy.IfChanged, { signal: controller.signal });
      for (let i = 0; i < 200 && lines().length === 0; i++) await Bun.sleep(10);
      expect(lines()).toHaveLength(1);
      controller.abort(reason);
      expect(await pending.then(() => undefined, (error: unknown) => error)).toBe(reason);
      const [pid, ...argv] = (lines()[0] ?? "").split(" ");
      expect(argv.join(" ")).toBe("kubectl get namespace team --ignore-not-found -o name --kubeconfig /etc/k.yaml");
      // The child is gone (killed, then reaped), and no later step started a command.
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
      for (const call of [
        () => k3s.health(chat(), { signal: controller.signal }),
        () => k3s.endpoints(chat(), { signal: controller.signal }),
        () => k3s.ensureImage("registry.example/chat:1", { signal: controller.signal }),
        () => k3s.remove(chat(), { signal: controller.signal }),
        () => k3s.stop(chat(), { signal: controller.signal }),
        () => k3s.rollout("omz-chat", { signal: controller.signal }),
      ]) {
        expect(await call().then(() => undefined, (error: unknown) => error)).toBe(reason);
      }
      expect(lines()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
