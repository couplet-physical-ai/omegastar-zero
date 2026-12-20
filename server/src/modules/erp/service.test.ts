import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { Output, images } from "../../lib/runtime/index.ts";
import type { Container, Mount } from "../../lib/runtime/index.ts";
import {
  HTTP_PORT,
  PROCESSES,
  SERVICE,
  backupsDir,
  checked,
  env,
  failed,
  jobOutput,
  redis,
  redisScript,
  spec,
  tailLines,
} from "./service.ts";
import type { Secrets } from "./store.ts";

function secrets(): Secrets {
  return {
    db_root: "root-pw",
    redis: "redis-pw",
    admin: "admin-pw",
    hook: "hook",
    service_key: null,
    sso: null,
  };
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("service", () => {
  test("one pod runs everything on its loopback", () => {
    const found = spec(secrets());
    expect(found.name).toBe(SERVICE);
    const names = found.containers.map((c: Container) => c.name);
    expect(names.length).toBe(PROCESSES.length);
    for (const process of PROCESSES) {
      expect(names).toContain(`erp-${process}`);
    }
    const db = found.containers[0]!;
    expect(db.image).toBe(images.ERP_MARIADB);
    expect(db.args).toContain("--bind-address=127.0.0.1");
    expect(db.readiness ?? null).toBeNull();
    expect(db.secretEnv[0]![1].expose()).toBe("root-pw");
  });

  test("only the web front faces out of the pod", () => {
    const found = spec(secrets());
    const front = found.containers.find((c: Container) => c.name === "erp-frontend")!;
    expect(front.image).toBe(images.ERP);
    expect(front.args).toEqual(["omz-erp", "frontend"]);
    expect(front.readiness).toEqual({ kind: "Tcp", port: HTTP_PORT });
    expect(front.env).toContainEqual(["OMZ_ERP_LISTEN", "0.0.0.0"]);
    expect(front.secretEnv.every(([key]: [string, unknown]) => key.startsWith("OMZ_ERP_"))).toBe(true);
    expect(found.ports[0]!.port).toBe(HTTP_PORT);
    expect(found.volumes.length).toBe(4);
    const text = JSON.stringify(found);
    expect(text.includes("root-pw") || text.includes("redis-pw")).toBe(false);
  });

  test("a command answers its output or why it failed", () => {
    const ran = new Output({ code: 0, stdout: bytes(" erp.local\n"), stderr: new Uint8Array() });
    expect(checked(ran, "bench")).toBe("erp.local");
    const refused = new Output({
      code: 1,
      stdout: bytes("erp.local\n"),
      stderr: bytes("Site erp.local does not exist\n"),
    });
    let error = "";
    try {
      checked(refused, "bench");
    } catch (caught) {
      error = (caught as Error).message;
    }
    expect(error).toContain("bench");
    expect(error).toContain("does not exist");
    const killed = new Output({ code: undefined, stdout: ran.stdout, stderr: ran.stderr });
    expect(() => checked(killed, "bench")).toThrow();
  });

  test("redis keeps the queue and not the cache", () => {
    const kept = redis(secrets(), "erp-queue", 8585, "Data");
    expect(kept.mounts.map((mount: Mount) => [mount.volume, mount.path])).toEqual([["omz-erp-redis", "/data"]]);
    expect(redis(secrets(), "erp-cache", 8584, "Nothing").mounts).toEqual([]);
    const queue = redisScript(8585, "Data");
    expect(queue).toContain("appendonly yes");
    expect(queue).toContain("port 8585");
    const cache = redisScript(8584, "Nothing");
    expect(cache).toContain("appendonly no");
    expect(cache).toContain("maxmemory");
    expect(env()).toContainEqual(["OMZ_ERP_DB_PORT", "8583"]);
    expect(backupsDir()).toBe("/home/frappe/frappe-bench/sites/erp.local/private/backups");
  });

  test("steps report their end", () => {
    expect(jobOutput("running\nlog")).toBeNull();
    expect(jobOutput("")).toBeNull();
    const done = jobOutput("done 0\nthe site exists\n")!;
    expect(done.success).toBe(true);
    expect(done.log).toBe("the site exists\n");
    const broken = jobOutput("done 1")!;
    expect(broken.success).toBe(false);
    expect(broken.log).toBe("");
  });

  test("failures keep the last lines", () => {
    expect(tailLines("a\nb\nc\nd\ne\nf\n")).toBe("b\nc\nd\ne\nf");
    expect(tailLines("")).toBe("");
    // `str::lines`: `\r\n` ends a line, a bare `\r` does not, and only one empty last line goes.
    expect(tailLines("a\r\nb\rc\r\n\n")).toBe("a\nb\rc\n");
    expect(failed("start", "").message).toBe("the ERP could not start");
    expect(failed("start", "boom").message).toBe("the ERP could not start: boom");
  });
});
