import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config } from "../../core/index.ts";
import { K3s } from "./k3s.ts";
import { ImageState, Runtime } from "./runtime.ts";
import { Container, type ServiceSpec, type Target } from "./spec.ts";

/// A stand-in for `k3s` that records each call's arguments in `calls` and prints `the logs`.
function recorder(dir: string): string {
  const program = join(dir, "runtime");
  const script = `#!/bin/sh\necho "$@" >> ${join(dir, "calls")}\necho the logs\n`;
  writeFileSync(program, script);
  chmodSync(program, 0o755);
  return program;
}

function calls(dir: string): string {
  const path = join(dir, "calls");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function spec(): ServiceSpec {
  return {
    name: "omz-app",
    hostname: undefined,
    containers: [new Container("app", "registry.example/app:1")],
    ports: [{ name: "http", port: 8080 }],
    volumes: [],
    hostAliases: [],
  };
}

describe("runtime", () => {
  test("each call reaches the cluster", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-runtime-"));
    try {
      const program = recorder(dir);
      const target: Target = { service: "omz-app", container: "app" };
      const k3s = new K3s({
        program,
        config: "/etc/rancher/k3s/k3s.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "127.0.0.1",
        storageClass: undefined,
      });
      await k3s.stop(spec());
      expect(calls(dir)).toContain("kubectl scale --kubeconfig /etc/rancher/k3s/k3s.yaml");
      expect((await k3s.logs(target, 5)).trim()).toBe("the logs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the config names the cluster and namespace", () => {
    const config = Config.default();
    config.dataDir = "/srv/omz";
    config.runtime.namespace = "team";
    expect(Runtime.fromConfig(config)).toEqual(
      new K3s({
        program: "k3s",
        config: "/etc/rancher/k3s/k3s.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "127.0.0.1",
        storageClass: undefined,
      }),
    );
    config.runtime.k3s = "/opt/k3s";
    config.runtime.k3sConfig = "/srv/k3s.yaml";
    config.runtime.access = "node_port";
    config.runtime.nodeAddress = "192.0.2.10";
    config.runtime.storageClass = "fast";
    expect(Runtime.fromConfig(config)).toEqual(
      new K3s({
        program: "/opt/k3s",
        config: "/srv/k3s.yaml",
        namespace: "team",
        access: "node_port",
        nodeAddress: "192.0.2.10",
        storageClass: "fast",
      }),
    );
  });

  test("off the node the cluster pulls images", async () => {
    const config = Config.default();
    config.runtime.k3s = "/nonexistent/k3s";
    const k3s = Runtime.fromConfig(config);
    expect(await k3s.ensureImage("registry.example/app:1")).toBe(ImageState.ByCluster);
  });
});
