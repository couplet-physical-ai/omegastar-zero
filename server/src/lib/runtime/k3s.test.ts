import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Secret } from "../../core/index.ts";
import { Output } from "./command.ts";
import { RuntimeError } from "./error.ts";
import {
  claim,
  crictlReason,
  deployment,
  execCommand,
  type FoundDeployment,
  health,
  K3s,
  KNOWN_FRESH,
  type K3sSettings,
  keep,
  namespace,
  parseOptional,
  parseService,
  pulledState,
  type Redirect,
  redirectManifests,
  secret,
  service,
  serviceEndpoints,
  volumeSelector,
} from "./k3s.ts";
import { Applied, Health, ImageState, Policy } from "./runtime.ts";
import { Container, ServiceSpec, type Target } from "./spec.ts";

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

/// The variant of the `RuntimeError` `call` throws.
function pullError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    if (error instanceof RuntimeError) return error.variant;
    throw error;
  }
  throw new Error("no error");
}

/// A failed command that wrote `stderr`.
function printed(stderr: string): Output {
  return new Output({ code: 1, stdout: new Uint8Array(), stderr: new TextEncoder().encode(stderr) });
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

  test("a surge spec rolls one new pod in before the old one goes, and a drain keeps a stopping container a while", () => {
    const plain = chat();
    const surge = chat();
    surge.rollout = "surge";
    const first = surge.containers[0];
    if (first === undefined) throw new Error("no container");
    first.drainSeconds = 10;
    expect(at(deployment(plain, "fp", "team"), "spec", "strategy")).toEqual({ type: "Recreate" });
    const made = deployment(surge, "fp", "team");
    expect(at(made, "spec", "strategy")).toEqual({ type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } });
    expect(at(made, "spec", "replicas")).toBe(1);
    const pod = at(made, "spec", "template", "spec");
    expect(at(pod, "containers", 0, "lifecycle")).toEqual({ preStop: { exec: { command: ["sleep", "10"] } } });
    expect(has(at(pod, "containers", 1), "lifecycle")).toBe(false);
    expect(has(at(deployment(plain, "fp", "team"), "spec", "template", "spec", "containers", 0), "lifecycle")).toBe(false);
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

  test("only a crictl that cannot run or reach a runtime here leaves the pull to the node", () => {
    expect(pulledState("i:1", out(0))).toBe(ImageState.Pulled);
    const spawn = new RuntimeError({ kind: "Spawn", command: "k3s crictl pull", source: new Error("ENOENT") });
    expect(pulledState("i:1", spawn)).toBe(ImageState.ByCluster);
    expect(pulledState("i:1", out(1), false)).toBe(ImageState.ByCluster);
    // A pull that ran here and failed, or did not finish, is an error that names the image.
    const refused = pullError(() => pulledState("i:1", out(1)));
    expect(refused).toEqual({ kind: "Pull", image: "i:1", reason: "permission denied" });
    const timeout = new RuntimeError({ kind: "Timeout", command: "k3s crictl pull", seconds: 1 });
    expect(pullError(() => pulledState("i:1", timeout))).toMatchObject({ kind: "Pull", image: "i:1" });
  });

  test("the registry's answer is crictl's last line without the logger's prefix", () => {
    const answer = 'failed to pull "docker.io/x:1": 429 Too Many Requests';
    const logfmt =
      'E1220 10:00:00.1 1 remote_image.go:180] "PullImage from image service failed" err="rpc"\n' +
      `time="2026-12-20T10:00:00Z" level=fatal msg="pulling image: ${answer.replaceAll('"', '\\"')}"\n`;
    expect(crictlReason(printed(logfmt))).toBe(`pulling image: ${answer}`);
    expect(crictlReason(printed(`FATA[0001] pulling image: ${answer}\n`))).toBe(`pulling image: ${answer}`);
    expect(crictlReason(printed("dial tcp: lookup registry.example: no such host\n\n"))).toBe(
      "dial tcp: lookup registry.example: no such host",
    );
    expect(crictlReason(printed(""))).not.toBe("");
  });

  test("a pull the node refuses is an error, unless crictl reaches no runtime here", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const log = join(dir, "argv.log");
      const program = join(dir, "k3s");
      const runtimeHere = join(dir, "runtime-here");
      // No image is present, and every pull fails as a registry limit does.
      // `crictl version` answers only while `runtime-here` exists.
      writeFileSync(
        program,
        `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n` +
          `  "crictl version") test -e '${runtimeHere}' ;;\n` +
          `  "crictl pull "*) echo 'level=fatal msg="429 Too Many Requests"' >&2; exit 1 ;;\n` +
          "  *) exit 1 ;;\nesac\n",
        { mode: 0o755 },
      );
      const k3s = new K3s({
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      writeFileSync(runtimeHere, "");
      const failed = await k3s.ensureImage("registry.example/chat:2").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failed).toBeInstanceOf(RuntimeError);
      expect((failed as RuntimeError).variant).toEqual({
        kind: "Pull",
        image: "registry.example/chat:2",
        reason: "429 Too Many Requests",
      });
      expect(readFileSync(log, "utf8").split("\n").filter((l) => l !== "")).toEqual([
        "crictl inspecti --quiet registry.example/chat:2",
        "crictl pull registry.example/chat:2",
        "crictl version",
      ]);
      rmSync(runtimeHere);
      expect(await k3s.ensureImage("registry.example/chat:2")).toBe(ImageState.ByCluster);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
  test("finding endpoints only reads the Service", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const log = join(dir, "argv.log");
      const answer = join(dir, "service.json");
      const program = join(dir, "k3s");
      // Logs its arguments and prints the Service in `answer`, if any.
      writeFileSync(program, `#!/bin/sh\necho "$*" >> '${log}'\ncat '${answer}' 2>/dev/null\nexit 0\n`, {
        mode: 0o755,
      });
      const k3s = new K3s({
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "node_port",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      expect(await k3s.findEndpoints(chat())).toEqual([]);
      const front = { spec: { clusterIP: "10.43.0.12", ports: [{ name: "http", port: 80, nodePort: 30080 }] } };
      writeFileSync(answer, JSON.stringify(front));
      const listed = await k3s.findEndpoints(chat());
      expect(listed.map((e) => [e.name, e.addr.toString()])).toEqual([["http", "192.0.2.10:30080"]]);
      const read = "kubectl get --kubeconfig /etc/k.yaml --namespace team service omz-chat --ignore-not-found -o json";
      expect(readFileSync(log, "utf8").split("\n").filter((l) => l !== "")).toEqual([read, read]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a service is replaced only once its images are on the node, and a failed pull leaves it running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const log = join(dir, "argv.log");
      const program = join(dir, "k3s");
      const running = join(dir, "deployment.json");
      const refuse = join(dir, "refuse-pulls");
      // Logs its arguments. The namespace exists, the Deployment is the one in `running`, no image is on the node,
      // and pulls fail while `refuse-pulls` exists.
      writeFileSync(
        program,
        `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n` +
          '  *"get namespace"*) echo namespace/team ;;\n' +
          `  *"get --kubeconfig"*" deployment "*) cat '${running}' ;;\n` +
          "  \"crictl inspecti \"*) exit 1 ;;\n" +
          `  "crictl pull "*) if test -e '${refuse}'; then echo 'level=fatal msg="unauthorized"' >&2; exit 1; fi ;;\n` +
          "  *) cat > /dev/null ;;\nesac\n",
        { mode: 0o755 },
      );
      const k3s = new K3s({
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      const lines = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : []);
      const old = { metadata: { annotations: { "omzero.io/spec": "old" } }, spec: { replicas: 1 }, status: { readyReplicas: 1 } };
      writeFileSync(running, JSON.stringify(old));
      const images = ["registry.example/chat:1", "registry.example/cache:1"];

      expect(await k3s.ensure(chat(), Policy.IfChanged)).toBe(Applied.Created);
      const made = lines();
      const applied = made.findIndex((line) => line.startsWith("kubectl apply"));
      expect(applied).toBeGreaterThan(-1);
      const pulls = made.filter((line) => line.startsWith("crictl "));
      expect(pulls.toSorted()).toEqual([
        ...images.map((image) => `crictl inspecti --quiet ${image}`),
        ...images.map((image) => `crictl pull ${image}`),
      ].toSorted());
      expect(made.slice(applied).some((line) => line.startsWith("crictl "))).toBe(false);

      // A failed pull stops before anything is applied.
      rmSync(log);
      writeFileSync(refuse, "");
      const failed = await k3s.ensure(chat(), Policy.IfChanged).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failed).toBeInstanceOf(RuntimeError);
      expect((failed as RuntimeError).variant).toMatchObject({ kind: "Pull", reason: "unauthorized" });
      expect(lines().some((line) => /\b(apply|rollout|scale|delete)\b/.test(line))).toBe(false);

      // A kept service pulls nothing.
      rmSync(log);
      const same = { ...old, metadata: { annotations: { "omzero.io/spec": ServiceSpec.fingerprint(chat()) } } };
      writeFileSync(running, JSON.stringify(same));
      expect(await k3s.ensure(chat(), Policy.IfChanged)).toBe(Applied.Kept);
      expect(lines().some((line) => line.startsWith("crictl "))).toBe(false);

      // A kept service whose spec now asks for a surge, made as Recreate (v0.2.5): only its strategy is patched,
      // nothing is applied, so its pod template and pod stay. A plain spec is never patched.
      rmSync(log);
      const recreate = { ...same, spec: { replicas: 1, strategy: { type: "Recreate" } } };
      writeFileSync(running, JSON.stringify(recreate));
      expect(await k3s.ensure(chat(), Policy.IfChanged)).toBe(Applied.Kept);
      expect(lines().some((line) => / (patch|apply|rollout) /.test(` ${line} `))).toBe(false);
      const surging = chat();
      surging.rollout = "surge";
      const server = surging.containers[0];
      if (server === undefined) throw new Error("no container");
      server.drainSeconds = 10;
      expect(ServiceSpec.fingerprint(surging)).toBe(ServiceSpec.fingerprint(chat()));
      expect(await k3s.ensure(surging, Policy.IfChanged)).toBe(Applied.Kept);
      const patched = lines().filter((line) => line.includes(" patch "));
      expect(patched).toEqual([
        'kubectl patch --kubeconfig /etc/k.yaml --namespace team deployment/omz-chat --type merge -p {"spec":{"strategy":{"rollingUpdate":{"maxSurge":1,"maxUnavailable":0},"type":"RollingUpdate"}}}',
      ]);
      expect(lines().some((line) => /\b(apply|rollout)\b/.test(line))).toBe(false);
      rmSync(log);
      writeFileSync(running, JSON.stringify({ ...recreate, spec: { replicas: 1, strategy: { type: "RollingUpdate" } } }));
      expect(await k3s.ensure(surging, Policy.IfChanged)).toBe(Applied.Kept);
      expect(lines().some((line) => line.includes(" patch "))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a kept service's next tick reads only its Deployment, and a NotFound answer drops what was cached", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const log = join(dir, "argv.log");
      const program = join(dir, "k3s");
      const space = join(dir, "namespace");
      const running = join(dir, "deployment.json");
      const front = join(dir, "service.json");
      // Logs its arguments. The namespace exists while `namespace` does, and applying the Namespace makes it.
      // An apply into a missing namespace fails as kubectl does.
      // The Deployment and the Service are the files' JSON, and every image is on the node.
      writeFileSync(
        program,
        `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n` +
          `  *"get namespace"*) if test -e '${space}'; then echo namespace/team; fi ;;\n` +
          `  "kubectl apply --server-side "*) cat > /dev/null; touch '${space}' ;;\n` +
          `  "kubectl apply "*) cat > /dev/null; test -e '${space}' && exit 0;` +
          ` echo 'Error from server (NotFound): error when creating "STDIN": namespaces "team" not found' >&2; exit 1 ;;\n` +
          `  *" deployment "*) cat '${running}' 2>/dev/null || true ;;\n` +
          `  *" service "*) cat '${front}' ;;\n` +
          "  *) cat > /dev/null ;;\nesac\n",
        { mode: 0o755 },
      );
      const settings: K3sSettings = {
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      };
      const k3s = new K3s(settings);
      const lines = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : []);
      // One engine tick: `engines.serve` is `ensure`, then `endpoints`.
      const tick = async (on = k3s): Promise<[string, string[]]> => {
        rmSync(log, { force: true });
        const applied = await on.ensure(chat(), Policy.IfChanged);
        const ends = await on.endpoints(chat());
        return [`${applied} ${ends.map((e) => `${e.name}=${e.addr.toString()}`).join(",")}`, lines()];
      };
      writeFileSync(space, "");
      const kept = { metadata: { annotations: { "omzero.io/spec": ServiceSpec.fingerprint(chat()) } }, spec: { replicas: 1 }, status: { readyReplicas: 1 } };
      writeFileSync(running, JSON.stringify(kept));
      writeFileSync(front, JSON.stringify({ spec: { clusterIP: "10.43.0.12", ports: [{ name: "http", port: 80 }] } }));
      const readNamespace = "kubectl get namespace team --ignore-not-found -o name --kubeconfig /etc/k.yaml";
      const readDeployment = "kubectl get --kubeconfig /etc/k.yaml --namespace team deployment omz-chat --ignore-not-found -o json";
      const applyService = "kubectl apply --kubeconfig /etc/k.yaml --namespace team --server-side --field-manager omzero --force-conflicts -f -";
      const readService = "kubectl get --kubeconfig /etc/k.yaml --namespace team service omz-chat -o json";

      // The first tick of the process looks at the namespace once and writes the Service once.
      expect(await tick()).toEqual(["Kept http=10.43.0.12:80", [readNamespace, readDeployment, applyService, readService]]);
      // The next ones read the Deployment only.
      expect(await tick()).toEqual(["Kept http=10.43.0.12:80", [readDeployment]]);
      // Another backend on the same cluster and namespace knows the same, as `Runtime.fromConfig` makes one per call.
      expect(await tick(new K3s(settings))).toEqual(["Kept http=10.43.0.12:80", [readDeployment]]);

      // The namespace goes, and the Deployment with it. The apply into it answers NotFound.
      // That drops what was cached: the namespace is made again and the apply runs once more.
      // The Service applied with the Deployment is read back, not written a second time.
      rmSync(space);
      rmSync(running);
      const [again, made] = await tick();
      expect(again).toBe("Created http=10.43.0.12:80");
      expect(made[0]).toBe(readDeployment);
      const create = "kubectl apply --server-side --field-manager omzero -f - --kubeconfig /etc/k.yaml";
      expect(made.slice(-5)).toEqual([applyService, readNamespace, create, applyService, readService]);
      expect(made.filter((line) => line === applyService)).toHaveLength(2);
      writeFileSync(running, JSON.stringify(kept));
      expect(await tick()).toEqual(["Kept http=10.43.0.12:80", [readDeployment]]);

      // A changed port writes the Service again; removing the service forgets it.
      const wider = chat();
      wider.ports = [...wider.ports, { name: "admin", port: 9000 }];
      rmSync(log);
      await k3s.endpoints(wider);
      expect(lines()).toEqual([applyService, readService]);
      rmSync(log);
      await k3s.endpoints(wider);
      expect(lines()).toEqual([]);
      await k3s.remove(wider);
      rmSync(log);
      await k3s.endpoints(wider);
      expect(lines()).toEqual([applyService, readService]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a pod that keeps stopping reads as a failing rollout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const program = join(dir, "k3s");
      const answers = {
        deployment: {
          metadata: { name: "omz-chat", generation: 3, annotations: { "deployment.kubernetes.io/revision": "3" } },
          spec: { replicas: 1 },
          status: { observedGeneration: 3, replicas: 1, updatedReplicas: 1, unavailableReplicas: 1 },
        },
        replicaset: {
          kind: "List",
          items: [{ metadata: { annotations: { "deployment.kubernetes.io/revision": "3" }, labels: { "pod-template-hash": "7c9" } } }],
        },
        pod: {
          kind: "List",
          items: [
            {
              metadata: { name: "omz-chat-7c9-x", labels: { "pod-template-hash": "7c9" } },
              spec: { containers: [{ name: "chat", resources: { limits: { memory: "4096Mi" }, requests: { memory: "1024Mi" } } }] },
              status: {
                phase: "Running",
                conditions: [{ type: "PodScheduled", status: "True" }, { type: "Ready", status: "False" }],
                containerStatuses: [
                  {
                    name: "chat",
                    image: "registry.example/chat:1",
                    restartCount: 5,
                    state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 2m40s restarting failed container" } },
                    lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } },
                  },
                ],
              },
            },
          ],
        },
        endpointslice: { kind: "List", items: [] },
      };
      for (const [kind, answer] of Object.entries(answers)) writeFileSync(join(dir, `${kind}.json`), JSON.stringify(answer));
      // Prints the answer file of the kind it is asked to get.
      writeFileSync(program, `#!/bin/sh\nfor word in "$@"; do test -e '${dir}'/"$word".json && cat '${dir}'/"$word".json; done\nexit 0\n`, {
        mode: 0o755,
      });
      const k3s = new K3s({
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      expect(await k3s.rollout("omz-chat")).toMatchObject({
        kind: "Failing",
        reason: "CrashLoop",
        pod: "omz-chat-7c9-x",
        container: "chat",
        restarts: 5,
        stopped: "OOMKilled",
        memory: "4096Mi",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("endpoint slices kubectl lists as null items are read as none yet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const program = join(dir, "k3s");
      const answers: Record<string, unknown> = {
        deployment: {
          metadata: { name: "omz-erp", generation: 1, annotations: { "deployment.kubernetes.io/revision": "1" } },
          spec: { replicas: 1 },
          status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 },
        },
        replicaset: {
          kind: "List",
          items: [{ metadata: { annotations: { "deployment.kubernetes.io/revision": "1" }, labels: { "pod-template-hash": "a1" } } }],
        },
        pod: {
          kind: "List",
          items: [
            {
              metadata: { name: "omz-erp-a1-x", labels: { "pod-template-hash": "a1" } },
              status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
            },
          ],
        },
        // What kubectl prints while the Service has no slice yet.
        endpointslice: { apiVersion: "v1", items: null, kind: "List", metadata: { resourceVersion: "" } },
      };
      const write = (): void => {
        for (const [kind, answer] of Object.entries(answers)) writeFileSync(join(dir, `${kind}.json`), JSON.stringify(answer));
      };
      write();
      writeFileSync(program, `#!/bin/sh\nfor word in "$@"; do test -e '${dir}'/"$word".json && cat '${dir}'/"$word".json; done\nexit 0\n`, {
        mode: 0o755,
      });
      const k3s = new K3s({
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      // The empty list is read, so the rollout waits for the Service to send to the new pod.
      expect((await k3s.rollout("omz-erp")).kind).toBe("Waiting");
      answers["endpointslice"] = {
        kind: "List",
        items: [{ endpoints: [{ conditions: { ready: true }, targetRef: { kind: "Pod", name: "omz-erp-a1-x" } }] }],
      };
      write();
      expect(await k3s.rollout("omz-erp")).toEqual({ kind: "Done", pod: "omz-erp-a1-x" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the four reads of a rollout run at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
    try {
      const program = join(dir, "k3s");
      const log = join(dir, "alone.log");
      // Each call waits, three seconds at most, until four calls have started; one that waited in vain says so.
      writeFileSync(
        program,
        `#!/bin/sh\ntouch '${dir}'/started.$$\nn=0\n` +
          `while set -- '${dir}'/started.*; [ $# -lt 4 ] && [ $n -lt 60 ]; do sleep 0.05; n=$((n+1)); done\n` +
          `[ $n -ge 60 ] && echo "$*" >> '${log}'\n` +
          'case "$*" in *" deployment "*) echo "{}" ;; *) echo \'{"items":[]}\' ;; esac\n',
        { mode: 0o755 },
      );
      const k3s = new K3s({
        program,
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      expect((await k3s.rollout("omz-chat")).kind).toBe("Waiting");
      expect(existsSync(log)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

/// A file engine's pod: a sidecar that starts first, an entrypoint replaced, a claim on its own class.
function files(): ServiceSpec {
  const engine = new Container("drive", "registry.example/files:1");
  engine.command = ["/bin/sh", "-c", "files init || true; files server"];
  engine.mounts = [
    { volume: "omz-files-data", path: "/var/lib/files" },
    { volume: "omz-files-config", path: "/etc/files" },
  ];
  engine.readiness = { kind: "Http", port: 9200, path: "/healthz" };
  engine.startup = { kind: "Tcp", port: 9200 };
  engine.secretEnv = [["JWT", new Secret("jwt-secret")]];
  const index = new Container("index", "registry.example/index:1");
  index.sidecar = true;
  index.startup = { kind: "Http", port: 9998, path: "/tika" };
  index.memoryMib = 1024;
  const setup = new Container("setup", "registry.example/setup:1");
  setup.command = ["chown", "-R", "1000:1000", "/var/lib/files"];
  setup.mounts = [{ volume: "omz-files-data", path: "/var/lib/files" }];
  setup.secretEnv = [["SEED", new Secret("seed-secret")]];
  return {
    name: "omz-files",
    hostname: undefined,
    containers: [engine],
    ports: [{ name: "http", port: 9200 }],
    volumes: [
      { name: "omz-files-data", sizeGib: 100, storageClass: "data-disk" },
      { name: "omz-files-config", sizeGib: 1 },
    ],
    hostAliases: [],
    initContainers: [setup, index],
  };
}

describe("k3s for file engines", () => {
  // The text every current engine's manifests had before the file-engine fields: pinned so running services keep
  // their fingerprint label and apply the same objects.
  test("specs without the new fields give the same manifests as before", () => {
    const spec = chat();
    const cache = spec.containers[1];
    if (cache !== undefined) cache.hostPorts = [{ port: 10000, protocol: "udp" }];
    spec.hostAliases = [{ ip: "192.0.2.5", hostnames: ["h"] }];
    spec.volumes.push({ name: "omz-chat-x", sizeGib: 1 });
    const k3s = new K3s({
      program: "k3s",
      config: "/c",
      namespace: "omz",
      access: "cluster_ip",
      nodeAddress: "192.0.2.1",
      storageClass: "local-path",
    });
    const print = ServiceSpec.fingerprint(spec);
    expect(print).toBe("51b91d274c49a6ab8c794f060616db4b9686739ca89e2e7b58948923714271c2");
    const text = JSON.stringify(k3s.manifests(spec, print)) + JSON.stringify(k3s.namespaceManifest());
    expect(new Bun.CryptoHasher("sha256").update(text).digest("hex")).toBe(
      "fbc2f5cfac0ffc64df0c1e6eef97ba7fe539226dc7744e1655e18dde4ec00eb9",
    );
  });

  test("a volume's own storage class wins over the runtime's", () => {
    const items = backend("cluster_ip").manifests(files(), "fp");
    const claims = items.filter((item) => at(item, "kind") === "PersistentVolumeClaim");
    expect(claims.map((item) => [at(item, "metadata", "name"), at(item, "spec", "storageClassName")])).toEqual([
      ["omz-files-data", "data-disk"],
      ["omz-files-config", "local-path"],
    ]);
    expect(at(claims[0], "spec", "resources", "requests", "storage")).toBe("100Gi");
    const bare = new K3s({
      program: "k3s",
      config: "/c",
      namespace: "team",
      access: "cluster_ip",
      nodeAddress: "192.0.2.1",
      storageClass: undefined,
    });
    const own = bare.manifests(files(), "fp").filter((item) => at(item, "kind") === "PersistentVolumeClaim");
    expect(at(own[0], "spec", "storageClassName")).toBe("data-disk");
    expect(has(at(own[1], "spec"), "storageClassName")).toBe(false);
  });

  test("init containers, sidecars, entrypoints and startup probes reach the pod", () => {
    const pod = at(deployment(files(), "fp", "team"), "spec", "template", "spec");
    const engine = at(pod, "containers", 0);
    expect(at(engine, "command")).toEqual(["/bin/sh", "-c", "files init || true; files server"]);
    expect(has(engine, "args")).toBe(false);
    expect(has(engine, "restartPolicy")).toBe(false);
    expect(at(engine, "startupProbe")).toEqual({
      tcpSocket: { port: 9200 },
      periodSeconds: 5,
      timeoutSeconds: 3,
      failureThreshold: 120,
    });
    expect(at(engine, "readinessProbe", "failureThreshold")).toBe(3);
    const init = at(pod, "initContainers");
    expect(Array.isArray(init) ? init.map((one) => at(one, "name")) : init).toEqual(["setup", "index"]);
    const setup = at(pod, "initContainers", 0);
    expect(at(setup, "command")).toEqual(["chown", "-R", "1000:1000", "/var/lib/files"]);
    expect(has(setup, "restartPolicy")).toBe(false);
    expect(at(setup, "env")).toEqual([
      { name: "SEED", valueFrom: { secretKeyRef: { name: "omz-files-env", key: "setup.SEED" } } },
    ]);
    expect(at(setup, "volumeMounts")).toEqual([{ name: "omz-files-data", mountPath: "/var/lib/files" }]);
    const index = at(pod, "initContainers", 1);
    expect(at(index, "restartPolicy")).toBe("Always");
    expect(at(index, "startupProbe", "httpGet")).toEqual({ path: "/tika", port: 9998 });
    expect(at(index, "resources", "limits", "memory")).toBe("1024Mi");
    expect(at(pod, "volumes")).toEqual([
      { name: "omz-files-data", persistentVolumeClaim: { claimName: "omz-files-data" } },
      { name: "omz-files-config", persistentVolumeClaim: { claimName: "omz-files-config" } },
    ]);
    expect(has(at(deployment(chat(), "fp", "team"), "spec", "template", "spec"), "initContainers")).toBe(false);
  });

  test("the secret holds the init containers' secrets too, never in the deployment", () => {
    const made = secret(files(), "team");
    expect(at(made, "data")).toEqual({
      "drive.JWT": Buffer.from("jwt-secret").toString("base64"),
      "setup.SEED": Buffer.from("seed-secret").toString("base64"),
    });
    const text = JSON.stringify(deployment(files(), "fp", "team"));
    expect(text).not.toContain("jwt-secret");
    expect(text).not.toContain("seed-secret");
  });

  test("volume removal selects only this runtime's claims under the spec's names", () => {
    expect(volumeSelector(files())).toBe(
      "omzero.io/managed-by=omzero,omzero.io/service in (omz-files-data,omz-files-config)",
    );
    const none = files();
    none.volumes = [];
    expect(volumeSelector(none)).toBeUndefined();
    // Each claim carries its own name as its service label, which the selector matches.
    const made = claim("omz-files-data", 1, "team", undefined);
    expect(at(made, "metadata", "labels")).toEqual({
      "omzero.io/managed-by": "omzero",
      "omzero.io/service": "omz-files-data",
    });
  });
});

describe("redirects", () => {
  test("a Service with the public address as external IP and the daemon as its one endpoint", () => {
    const [front, slice] = redirectManifests("omz", {
      name: "omz-drive-issuer",
      from: { ip: "203.0.113.7", port: 7443 },
      to: { ip: "10.0.0.5", port: 7443 },
    }) as [Record<string, unknown>, Record<string, unknown>];
    expect(front).toEqual({
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        labels: { "omzero.io/managed-by": "omzero", "omzero.io/service": "omz-drive-issuer" },
        name: "omz-drive-issuer",
        namespace: "omz",
      },
      spec: { externalIPs: ["203.0.113.7"], ports: [{ name: "redirect", port: 7443, protocol: "TCP", targetPort: 7443 }] },
    });
    expect(slice).toMatchObject({
      apiVersion: "discovery.k8s.io/v1",
      kind: "EndpointSlice",
      addressType: "IPv4",
      endpoints: [{ addresses: ["10.0.0.5"], conditions: { ready: true } }],
      ports: [{ name: "redirect", port: 7443, protocol: "TCP" }],
    });
    expect((slice["metadata"] as { labels: Record<string, string> }).labels["kubernetes.io/service-name"]).toBe("omz-drive-issuer");
    const v6 = redirectManifests("omz", { name: "r", from: { ip: "2001:db8::7", port: 443 }, to: { ip: "fd00::5", port: 7443 } });
    expect((v6[1] as Record<string, unknown>)["addressType"]).toBe("IPv6");
  });
});

/// A `k3s` in a fresh directory that logs its arguments and runs `cases` (the arms of a `case "$*"`).
function fake(cases: (dir: string) => string): { k3s: K3s; lines: () => string[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "omz-k3s-"));
  const log = join(dir, "argv.log");
  const program = join(dir, "k3s");
  writeFileSync(program, `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n${cases(dir)}  *) cat > /dev/null ;;\nesac\n`, { mode: 0o755 });
  const k3s = new K3s({
    program,
    config: "/etc/k.yaml",
    namespace: "team",
    access: "cluster_ip",
    nodeAddress: "192.0.2.10",
    storageClass: undefined,
  });
  const lines = (): string[] => {
    const read = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : [];
    rmSync(log, { force: true });
    return read;
  };
  return { k3s, lines, dir };
}

describe("what a process knows about its namespace", () => {
  test("a redirect is applied or removed once until it changes, and a NotFound answer drops that", async () => {
    const { k3s, lines, dir } = fake(
      (home) =>
        `  *"get namespace"*) echo namespace/team ;;\n` +
        `  *"delete"*) if test -e '${home}/gone'; then echo 'Error from server (NotFound): namespaces "team" not found' >&2; exit 1; fi ;;\n`,
    );
    try {
      const redirect: Redirect = { name: "omz-drive-issuer", from: { ip: "203.0.113.7", port: 7443 }, to: { ip: "10.0.0.5", port: 7443 } };
      const apply = "kubectl apply --kubeconfig /etc/k.yaml --namespace team --server-side --field-manager omzero --force-conflicts -f -";
      const remove =
        "kubectl delete --kubeconfig /etc/k.yaml --namespace team service,endpointslice " +
        "-l omzero.io/managed-by=omzero,omzero.io/service=omz-drive-issuer --ignore-not-found";
      await k3s.ensureRedirect(redirect);
      expect(lines()).toEqual(["kubectl get namespace team --ignore-not-found -o name --kubeconfig /etc/k.yaml", apply]);
      await k3s.ensureRedirect(redirect);
      expect(lines()).toEqual([]);
      await k3s.ensureRedirect({ ...redirect, to: { ip: "10.0.0.6", port: 7443 } });
      expect(lines()).toEqual([apply]);
      await k3s.removeRedirect(redirect.name);
      await k3s.removeRedirect(redirect.name);
      expect(lines()).toEqual([remove]);
      await k3s.ensureRedirect(redirect);
      expect(lines()).toEqual([apply]);
      // The namespace went: the delete answers NotFound, and the next apply looks at the namespace again.
      writeFileSync(join(dir, "gone"), "");
      const failed = await k3s.removeRedirect(redirect.name).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((failed as RuntimeError).kind).toBe("Failed");
      rmSync(join(dir, "gone"));
      await k3s.removeRedirect(redirect.name);
      await k3s.ensureRedirect(redirect);
      expect(lines()).toEqual([remove, remove, "kubectl get namespace team --ignore-not-found -o name --kubeconfig /etc/k.yaml", apply]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a Service or redirect deleted behind the process's back comes back once what it knows is stale", async () => {
    const { k3s, lines, dir } = fake(
      (home) =>
        `  *"get namespace"*) echo namespace/team ;;\n` +
        `  "kubectl apply "*) cat > /dev/null; echo '{"spec":{"clusterIP":"10.43.0.12","ports":[{"name":"http","port":80}]}}' > '${home}/service.json' ;;\n` +
        `  *" service "*) if test -e '${home}/service.json'; then cat '${home}/service.json';` +
        ` else echo 'Error from server (NotFound): services "omz-chat" not found' >&2; exit 1; fi ;;\n`,
    );
    const saved = KNOWN_FRESH.ms;
    try {
      const readNamespace = "kubectl get namespace team --ignore-not-found -o name --kubeconfig /etc/k.yaml";
      const apply = "kubectl apply --kubeconfig /etc/k.yaml --namespace team --server-side --field-manager omzero --force-conflicts -f -";
      const readService = "kubectl get --kubeconfig /etc/k.yaml --namespace team service omz-chat -o json";
      const ends = async (): Promise<string> => (await k3s.endpoints(chat())).map((e) => `${e.name}=${e.addr.toString()}`).join(",");
      expect([await ends(), lines()]).toEqual(["http=10.43.0.12:80", [readNamespace, apply, readService]]);
      expect([await ends(), lines()]).toEqual(["http=10.43.0.12:80", []]);
      // Once stale, the Service is read again, and not written while it is there.
      KNOWN_FRESH.ms = 0;
      expect([await ends(), lines()]).toEqual(["http=10.43.0.12:80", [readService]]);
      // Someone deleted it: it is written again in the same call.
      rmSync(join(dir, "service.json"));
      expect([await ends(), lines()]).toEqual(["http=10.43.0.12:80", [readService, readNamespace, apply, readService]]);
      // A redirect is applied again too, without another look at the namespace.
      const redirect: Redirect = { name: "omz-drive-issuer", from: { ip: "203.0.113.7", port: 7443 }, to: { ip: "10.0.0.5", port: 7443 } };
      await k3s.ensureRedirect(redirect);
      await k3s.ensureRedirect(redirect);
      expect(lines()).toEqual([apply, apply]);
    } finally {
      KNOWN_FRESH.ms = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a role that may not read namespaces is asked once, a cluster that does not answer every time", async () => {
    const { k3s, lines, dir } = fake(
      (home) =>
        `  *"get namespace"*) if test -e '${home}/down'; then echo 'The connection to the server 127.0.0.1:6443 was refused' >&2;` +
        ` else echo 'Error from server (Forbidden): namespaces "team" is forbidden' >&2; fi; exit 1 ;;\n`,
    );
    try {
      const read = "kubectl get namespace team --ignore-not-found -o name --kubeconfig /etc/k.yaml";
      const redirect: Redirect = { name: "r", from: { ip: "203.0.113.7", port: 7443 }, to: { ip: "10.0.0.5", port: 7443 } };
      writeFileSync(join(dir, "down"), "");
      await k3s.ensureRedirect(redirect);
      await k3s.ensureRedirect({ ...redirect, name: "s" });
      expect(lines().filter((line) => line === read)).toHaveLength(2);
      rmSync(join(dir, "down"));
      await k3s.ensureRedirect({ ...redirect, name: "t" });
      await k3s.ensureRedirect({ ...redirect, name: "u" });
      expect(lines().filter((line) => line === read)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
