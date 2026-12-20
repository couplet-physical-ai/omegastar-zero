import { describe, expect, test } from "bun:test";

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
