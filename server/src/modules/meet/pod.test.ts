import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { K3S_CONFIG } from "../../core/index.ts";
import { K3s, ServiceSpec } from "../../lib/runtime/index.ts";
import { type Plan, names, spec } from "./pod.ts";
import type { SecretFields } from "./secrets.ts";

const MANIFEST_HEADER = `# What the server applies on K3s when Meetings turn on, in the namespace omz, rendered from the meet spec.
# Values in angle brackets stand for the secrets the server makes under its data directory;
# work.example.com stands for the server's domain and 192.0.2.10 for the address the video bridge advertises.
# After changing the spec or an image: OMZ_WRITE_MANIFESTS=1 bun test src/modules/meet/pod.test.ts
`;

type Value = null | boolean | number | string | Value[] | { [key: string]: Value };

function isObject(value: unknown): value is { [key: string]: Value } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A `serde_json::Value`: objects are `BTreeMap`s, so their keys come out sorted by UTF-8 bytes. */
function sorted(value: Value): Value {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (isObject(value)) {
    const keys = Object.keys(value).toSorted((left, right) =>
      Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
    );
    const out: { [key: string]: Value } = {};
    for (const key of keys) {
      out[key] = sorted(value[key] ?? null);
    }
    return out;
  }
  return value;
}

/** Secrets as `stringData`, so the placeholders read as themselves. */
function readable(source: Value): Value {
  const item = sorted(source);
  if (!isObject(item)) {
    return item;
  }
  const data = item["data"];
  delete item["data"];
  if (isObject(data)) {
    const plain: { [key: string]: Value } = {};
    for (const [key, value] of Object.entries(data)) {
      plain[key] = Buffer.from(String(value), "base64").toString("utf8");
    }
    item["stringData"] = plain;
  }
  return sorted(item);
}

function secrets(): SecretFields {
  return {
    jwt: "jwt-secret",
    jicofo: "jicofo-pass",
    jvb: "jvb-pass",
    turn: "turn-secret",
  };
}

function plan(): Plan {
  return {
    domain: "work.example.com",
    advertise: ["192.0.2.10", "198.51.100.7"],
    turn: false,
  };
}

function env(made: ServiceSpec, container: string, key: string): string | undefined {
  return made.containers.find((c) => c.name === container)?.env.find(([k]) => k === key)?.[1];
}

function secretKeys(made: ServiceSpec, container: string): string[] {
  const found = made.containers.find((c) => c.name === container);
  if (found === undefined) {
    throw new Error(`no container ${container}`);
  }
  return found.secretEnv.map(([k]) => k);
}

describe("tests", () => {
  /** `deploy/k3s/meet/omz-meet.yaml` is what the server applies; JSON documents are YAML too. */
  test("the_manifests_in_deploy_are_what_the_server_applies", () => {
    const path = join(import.meta.dir, "../../../../deploy/k3s/meet/omz-meet.yaml");
    const cluster = new K3s({
      program: "k3s",
      config: K3S_CONFIG,
      namespace: "omz",
      access: "cluster_ip",
      nodeAddress: "127.0.0.1",
      storageClass: undefined,
    });
    const placeholders: SecretFields = {
      jwt: "<meet-jwt-secret>",
      jicofo: "<meet-jicofo-password>",
      jvb: "<meet-bridge-password>",
      turn: "<meet-turn-secret>",
    };
    const made = spec(
      {
        domain: "work.example.com",
        advertise: ["192.0.2.10"],
        turn: true,
      },
      placeholders,
    );
    let rendered = MANIFEST_HEADER;
    for (const item of cluster.manifests(made, ServiceSpec.fingerprint(made))) {
      rendered += "---\n";
      rendered += JSON.stringify(readable(item as Value), null, 2);
      rendered += "\n";
    }
    if (process.env["OMZ_WRITE_MANIFESTS"] !== undefined) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, rendered);
    }
    let checkedIn = "";
    try {
      checkedIn = readFileSync(path, "utf8");
    } catch {
      checkedIn = "";
    }
    expect(
      checkedIn === rendered,
      `${path} is out of date: OMZ_WRITE_MANIFESTS=1 bun test src/modules/meet/pod.test.ts`,
    ).toBe(true);
  });

  test("the_pod_runs_four_containers_behind_the_meet_host", () => {
    const made = spec(plan(), secrets());
    expect(made.name).toBe("omz-meet");
    expect(made.volumes.length).toBe(0);
    expect(made.containers.map((c) => c.name)).toEqual([
      "meet-prosody",
      "meet-jicofo",
      "meet-jvb",
      "meet-web",
    ]);
    expect(made.containers.map((c) => c.image)).toEqual([
      "ghcr.io/jitsi/prosody:stable-11509-2",
      "ghcr.io/jitsi/jicofo:stable-11509-2",
      "ghcr.io/jitsi/jvb:stable-11509-2",
      "ghcr.io/jitsi/web:stable-11509-2",
    ]);
    expect(made.containers.every((c) => c.hostPorts.length === 0 || c.name === "meet-jvb")).toBe(
      true,
    );
    expect(env(made, "meet-web", "PUBLIC_URL")).toBe("https://meet.work.example.com");
    expect(env(made, "meet-prosody", "TOKEN_AUTH_URL")).toBe(
      "https://work.example.com/api/v1/meet/auth?room={room}",
    );
    expect(env(made, "meet-prosody", "AUTH_TYPE")).toBe("jwt");
    expect(env(made, "meet-prosody", "JWT_APP_ID")).toBe("omz");
    expect(env(made, "meet-prosody", "JWT_ACCEPTED_AUDIENCES")).toBe("jitsi");
    expect(env(made, "meet-prosody", "ENABLE_GUESTS")).toBe("1");
    expect(env(made, "meet-jvb", "JVB_ADVERTISE_IPS")).toBe("192.0.2.10,198.51.100.7");
    expect(env(made, "meet-jvb", "JVB_PORT")).toBe("10000");
    expect(env(made, "meet-jvb", "TURN_HOST")).toBeUndefined();
    expect(secretKeys(made, "meet-prosody")).toEqual([
      "JWT_APP_SECRET",
      "JICOFO_AUTH_PASSWORD",
      "JVB_AUTH_PASSWORD",
    ]);
    expect(secretKeys(made, "meet-jicofo")).toEqual(["JICOFO_AUTH_PASSWORD"]);
    expect(secretKeys(made, "meet-jvb")).toEqual(["JVB_AUTH_PASSWORD"]);
    expect(secretKeys(made, "meet-web").length).toBe(0);
    const jvb = made.containers.find((c) => c.name === "meet-jvb");
    expect(jvb?.hostPorts).toEqual([{ port: 10000, protocol: "udp" }]);
    expect(jvb?.readiness).toEqual({ kind: "Http", port: 8080, path: "/about/health" });
    expect(made.ports.map((p) => [p.name, p.port])).toEqual([
      ["http", 8000],
      ["colibri", 8080],
      ["jicofo", 8888],
    ]);
    expect(ServiceSpec.toJson(made).includes("jwt-secret")).toBe(false);
  });

  test("turn_adds_a_relay_on_tcp_3478_that_prosody_hands_out", () => {
    const made = spec({ ...plan(), turn: true }, secrets());
    const turn = made.containers.find((c) => c.name === "meet-turn");
    if (turn === undefined) {
      throw new Error("no meet-turn container");
    }
    expect(turn.image).toBe("docker.io/coturn/coturn:4.7.0");
    expect(turn.hostPorts).toEqual([{ port: 3478, protocol: "tcp" }]);
    expect(turn.args).toContain("--static-auth-secret=$TURN_SECRET");
    expect(turn.args).toContain("--min-port=49160");
    expect(turn.args).toContain("--max-port=49200");
    expect(turn.args).toContain("--listening-port=3478");
    expect(secretKeys(made, "meet-turn")).toEqual(["TURN_SECRET"]);
    expect(secretKeys(made, "meet-prosody")).toContain("TURN_CREDENTIALS");
    expect(env(made, "meet-prosody", "TURN_HOST")).toBe("meet.work.example.com");
    expect(env(made, "meet-prosody", "TURN_PORT")).toBe("3478");
    expect(env(made, "meet-prosody", "TURN_TRANSPORT")).toBe("tcp");
    expect(names().name).toBe("omz-meet");
    expect(names().containers.length).toBe(4);
  });
});
