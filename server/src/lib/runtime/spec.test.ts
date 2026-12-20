import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { Secret } from "../../core/index.ts";
import { Container, Protocol, ServiceSpec } from "./spec.ts";

function spec(secret: string): ServiceSpec {
  const container = new Container("app", "registry.example/app:1");
  container.secretEnv = [["TOKEN", new Secret(secret)]];
  return {
    name: "omz-app",
    hostname: undefined,
    containers: [container],
    ports: [],
    volumes: [],
    hostAliases: [],
  };
}

describe("spec", () => {
  test("the fingerprint follows every field but never holds a secret", () => {
    const one = spec("hunter2");
    const print = ServiceSpec.fingerprint(one);
    expect(print.length).toBe(64);
    expect(print).toBe(ServiceSpec.fingerprint(spec("hunter2")));
    expect(print).not.toBe(ServiceSpec.fingerprint(spec("hunter3")));
    const moved = spec("hunter2");
    moved.hostname = "omz-app";
    expect(print).not.toBe(ServiceSpec.fingerprint(moved));
    const text = ServiceSpec.toJson(one);
    expect(text.includes("hunter2")).toBe(false);
    expect(ServiceSpec.images(one)).toEqual(["registry.example/app:1"]);
  });

  test("host ports change the fingerprint only when set", () => {
    const plain = spec("hunter2");
    const text = ServiceSpec.toJson(plain);
    expect(text.includes("host_ports")).toBe(false);
    const media = spec("hunter2");
    const container = media.containers[0];
    if (container !== undefined) {
      container.hostPorts = [{ port: 10000, protocol: Protocol.Udp }];
    }
    expect(ServiceSpec.fingerprint(plain)).not.toBe(ServiceSpec.fingerprint(media));
    const mediaText = ServiceSpec.toJson(media);
    expect(mediaText.includes(`"host_ports":[{"port":10000,"protocol":"udp"}]`)).toBe(true);
    expect(Protocol.asStr(Protocol.Tcp)).toBe("tcp");
    expect(Protocol.asStr(Protocol.Udp)).toBe("udp");
  });

  // Not a Rust test: pins the exact serde_json text the Rust fingerprint hashed, so running services keep their label.
  test("the serialized spec is serde's text", () => {
    const container = new Container("app", "registry.example/app:1");
    container.args = ["--x"];
    container.env = [["A", "b\"\n"]];
    container.secretEnv = [["TOKEN", new Secret("hunter2")]];
    container.mounts = [{ volume: "data", path: "/data" }];
    container.readiness = { kind: "Http", port: 8080, path: "/health" };
    container.memoryMib = 512;
    const tcp = new Container("db", "registry.example/db:1");
    tcp.readiness = { kind: "Tcp", port: 5432 };
    const full: ServiceSpec = {
      name: "omz-app",
      hostname: "app",
      containers: [container, tcp],
      ports: [{ name: "http", port: 8080 }],
      volumes: [{ name: "data", sizeGib: 5 }],
      hostAliases: [{ ip: "192.0.2.1", hostnames: ["host.containers.internal"] }],
    };
    expect(ServiceSpec.toJson(full)).toBe(
      '{"name":"omz-app","hostname":"app","containers":[{"name":"app","image":"registry.example/app:1",' +
        '"args":["--x"],"env":[["A","b\\"\\n"]],' +
        '"secret_env":[["TOKEN","f52fbd32b2b3b86ff88ef6c490628285f482af15ddcb29541f94bcf526a3f6c7"]],' +
        '"mounts":[{"volume":"data","path":"/data"}],"readiness":{"Http":{"port":8080,"path":"/health"}},' +
        '"memory_mib":512},{"name":"db","image":"registry.example/db:1","args":[],"env":[],"secret_env":[],' +
        '"mounts":[],"readiness":{"Tcp":{"port":5432}},"memory_mib":null}],"ports":[{"name":"http","port":8080}],' +
        '"volumes":[{"name":"data","size_gib":5}],"host_aliases":[{"ip":"192.0.2.1","hostnames":["host.containers.internal"]}]}',
    );
    expect(ServiceSpec.toJson(spec("x"))).toStartWith('{"name":"omz-app","hostname":null,');
  });
});

describe("spec additions for file engines", () => {
  test("a spec without the new fields keeps its text and fingerprint", () => {
    const plain = spec("hunter2");
    const before = ServiceSpec.toJson(plain);
    const container = plain.containers[0];
    if (container === undefined) throw new Error("no container");
    container.command = [];
    container.sidecar = false;
    container.drainSeconds = 0;
    plain.initContainers = [];
    plain.rollout = "replace";
    plain.volumes = [{ name: "data", sizeGib: 1, storageClass: undefined }];
    const bare = spec("hunter2");
    bare.volumes = [{ name: "data", sizeGib: 1 }];
    expect(ServiceSpec.toJson(plain)).toBe(ServiceSpec.toJson(bare));
    expect(before).not.toContain("init_containers");
    expect(Object.keys(new Container("x", "registry.example/x:1"))).toEqual([
      "name",
      "image",
      "args",
      "env",
      "secretEnv",
      "mounts",
      "readiness",
      "memoryMib",
      "hostPorts",
    ]);
  });

  test("each new field shows in the text and changes the fingerprint", () => {
    const base = spec("hunter2");
    base.volumes = [{ name: "data", sizeGib: 1 }];
    const print = ServiceSpec.fingerprint(base);
    const changes: ((one: ServiceSpec) => void)[] = [
      (one) => {
        const c = one.containers[0];
        if (c !== undefined) c.command = ["/bin/sh", "-c", "run"];
      },
      (one) => {
        const c = one.containers[0];
        if (c !== undefined) c.startup = { kind: "Tcp", port: 1 };
      },
      (one) => {
        const c = one.containers[0];
        if (c !== undefined) c.sidecar = true;
      },
      (one) => {
        one.volumes = [{ name: "data", sizeGib: 1, storageClass: "data-disk" }];
      },
      (one) => {
        one.initContainers = [new Container("setup", "registry.example/setup:1")];
      },
    ];
    const prints = new Set<string>([print]);
    for (const change of changes) {
      const one = spec("hunter2");
      one.volumes = [{ name: "data", sizeGib: 1 }];
      change(one);
      prints.add(ServiceSpec.fingerprint(one));
    }
    expect(prints.size).toBe(changes.length + 1);
  });

  test("the new fields are written after the old ones", () => {
    const app = new Container("app", "registry.example/app:1");
    app.command = ["/bin/sh", "-c", "init; serve"];
    app.startup = { kind: "Http", port: 9200, path: "/healthz" };
    const side = new Container("index", "registry.example/index:1");
    side.sidecar = true;
    side.secretEnv = [["TOKEN", new Secret("hunter2")]];
    const full: ServiceSpec = {
      name: "omz-files",
      hostname: undefined,
      containers: [app],
      ports: [],
      volumes: [{ name: "omz-files-data", sizeGib: 100, storageClass: "data-disk" }],
      hostAliases: [],
      initContainers: [side],
    };
    expect(ServiceSpec.toJson(full)).toBe(
      '{"name":"omz-files","hostname":null,"containers":[{"name":"app","image":"registry.example/app:1",' +
        '"args":[],"env":[],"secret_env":[],"mounts":[],"readiness":null,"memory_mib":null,' +
        '"command":["/bin/sh","-c","init; serve"],"startup":{"Http":{"port":9200,"path":"/healthz"}}}],"ports":[],' +
        '"volumes":[{"name":"omz-files-data","size_gib":100,"storage_class":"data-disk"}],"host_aliases":[],' +
        '"init_containers":[{"name":"index","image":"registry.example/index:1","args":[],"env":[],' +
        '"secret_env":[["TOKEN","f52fbd32b2b3b86ff88ef6c490628285f482af15ddcb29541f94bcf526a3f6c7"]],' +
        '"mounts":[],"readiness":null,"memory_mib":null,"sidecar":true}]}',
    );
    expect(ServiceSpec.toJson(full)).not.toContain("hunter2");
    expect(ServiceSpec.images(full)).toEqual(["registry.example/app:1", "registry.example/index:1"]);
  });

  test("the rollout and drain times show in the text but leave the fingerprint, so they restart nothing", () => {
    const base = spec("hunter2");
    const print = ServiceSpec.fingerprint(base);
    const text = ServiceSpec.toJson(base);
    const rolled = spec("hunter2");
    rolled.rollout = "surge";
    const first = rolled.containers[0];
    if (first === undefined) throw new Error("no container");
    first.drainSeconds = 10;
    expect(ServiceSpec.toJson(rolled)).not.toBe(text);
    expect(ServiceSpec.toJson(rolled)).toContain('"drain_seconds":10');
    expect(ServiceSpec.fingerprint(rolled)).toBe(print);
    // A spec without them hashes its whole text, byte for byte, as before.
    expect(print).toBe(createHash("sha256").update(text).digest("hex"));
  });
});
