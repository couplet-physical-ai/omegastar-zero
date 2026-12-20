import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RuntimeError } from "./error.ts";
import { K3s, KEPT_BYTES, lastBytes } from "./k3s.ts";
import { Container, type ServiceSpec, type Target } from "./spec.ts";

const TARGET: Target = { service: "omz-files", container: "drive" };

/// A stand-in for `k3s` that logs its arguments to `calls`, then runs what follows `--` on this machine,
/// as `kubectl exec` runs it in the container. Without `--` it prints nothing and succeeds.
function cluster(dir: string): K3s {
  const program = join(dir, "k3s");
  const script = [
    "#!/bin/sh",
    `echo "$*" >> '${join(dir, "calls")}'`,
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
    '[ "$#" -gt 0 ] || exit 0',
    "shift",
    'exec "$@"',
    "",
  ].join("\n");
  writeFileSync(program, script, { mode: 0o755 });
  return new K3s({
    program,
    config: "/etc/k.yaml",
    namespace: "team",
    access: "cluster_ip",
    nodeAddress: "192.0.2.10",
    storageClass: undefined,
  });
}

function calls(dir: string): string[] {
  const path = join(dir, "calls");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line !== "") : [];
}

function spec(): ServiceSpec {
  return {
    name: "omz-files",
    hostname: undefined,
    containers: [new Container("drive", "registry.example/files:1")],
    ports: [],
    volumes: [
      { name: "omz-files-data", sizeGib: 100, storageClass: "data-disk" },
      { name: "omz-files-config", sizeGib: 1 },
    ],
    hostAliases: [],
  };
}

async function within(dir: string, run: (k3s: K3s) => Promise<void>): Promise<void> {
  try {
    await run(cluster(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const scratch = (): string => mkdtempSync(join(tmpdir(), "omz-stream-"));
const failure = (pending: Promise<unknown>): Promise<unknown> => pending.then(() => undefined, (error: unknown) => error);

describe("streaming exec", () => {
  test("execToFile writes the container's output to the file, owner-only", async () => {
    const dir = scratch();
    await within(dir, async (k3s) => {
      const file = join(dir, "backup.tar");
      writeFileSync(file, "x".repeat(10 * 1024 * 1024), { mode: 0o644 });
      const size = 3 * 1024 * 1024 + 17;
      const out = await k3s.execToFile(TARGET, ["sh", "-c", `head -c ${size} /dev/zero; echo done >&2`], file);
      expect(out.success()).toBe(true);
      expect(out.stdout.length).toBe(0);
      expect(new TextDecoder().decode(out.stderr).trim()).toBe("done");
      expect(statSync(file).size).toBe(size);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(calls(dir)).toEqual([
        `kubectl exec --kubeconfig /etc/k.yaml --namespace team deployment/omz-files -c drive -- sh -c head -c ${size} /dev/zero; echo done >&2`,
      ]);
    });
  });

  test("a non-zero exit is answered and leaves the file to the caller", async () => {
    const dir = scratch();
    await within(dir, async (k3s) => {
      const file = join(dir, "backup.tar");
      const out = await k3s.execToFile(TARGET, ["sh", "-c", "printf part; echo changed >&2; exit 1"], file);
      expect(out.code).toBe(1);
      expect(readFileSync(file, "utf8")).toBe("part");
    });
  });

  test("execFromFile feeds the file to the container and keeps the end of its output", async () => {
    const dir = scratch();
    await within(dir, async (k3s) => {
      const file = join(dir, "backup.tar");
      const size = KEPT_BYTES * 2 + 5;
      writeFileSync(file, Buffer.alloc(size, 0x61));
      const counted = await k3s.execFromFile(TARGET, ["wc", "-c"], file);
      expect(counted.success()).toBe(true);
      expect(counted.text()).toBe(String(size));
      expect(calls(dir)[0]).toBe(
        "kubectl exec --kubeconfig /etc/k.yaml --namespace team -i deployment/omz-files -c drive -- wc -c",
      );
      const echoed = await k3s.execFromFile(TARGET, ["cat"], file);
      expect(echoed.stdout.length).toBe(KEPT_BYTES);
      const missing = await failure(k3s.execFromFile(TARGET, ["cat"], join(dir, "absent.tar")));
      expect((missing as NodeJS.ErrnoException).code).toBe("ENOENT");
      expect(calls(dir)).toHaveLength(2);
    });
  });

  test("an abort kills the copy, rejects with its reason and removes the partial file", async () => {
    const dir = scratch();
    await within(dir, async (k3s) => {
      const file = join(dir, "backup.tar");
      const controller = new AbortController();
      const reason = new Error("the request went away");
      const pending = k3s.execToFile(TARGET, ["sh", "-c", "printf part; exec sleep 30"], file, {
        signal: controller.signal,
      });
      for (let i = 0; i < 200 && !(existsSync(file) && statSync(file).size > 0); i++) await Bun.sleep(10);
      const started = Date.now();
      controller.abort(reason);
      expect(await failure(pending)).toBe(reason);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(existsSync(file)).toBe(false);
      // An aborted signal starts nothing.
      expect(await failure(k3s.execToFile(TARGET, ["true"], file, { signal: controller.signal }))).toBe(reason);
      expect(calls(dir)).toHaveLength(1);
    });
  });

  test("a time limit fails the copy with a timeout and removes the partial file", async () => {
    const dir = scratch();
    await within(dir, async (k3s) => {
      const file = join(dir, "backup.tar");
      const slow = await failure(k3s.execToFile(TARGET, ["sleep", "30"], file, { limitMs: 100 }));
      expect(slow instanceof RuntimeError && slow.variant.kind === "Timeout").toBe(true);
      expect(existsSync(file)).toBe(false);
      writeFileSync(file, "archive");
      const stuck = await failure(k3s.execFromFile(TARGET, ["sleep", "30"], file, { limitMs: 100 }));
      expect(stuck instanceof RuntimeError && stuck.variant.kind === "Timeout").toBe(true);
      expect(readFileSync(file, "utf8")).toBe("archive");
    });
  });

  test("a runtime that cannot start fails with a spawn error and removes the file", async () => {
    const dir = scratch();
    try {
      const k3s = new K3s({
        program: join(dir, "absent"),
        config: "/etc/k.yaml",
        namespace: "team",
        access: "cluster_ip",
        nodeAddress: "192.0.2.10",
        storageClass: undefined,
      });
      const file = join(dir, "backup.tar");
      const error = await failure(k3s.execToFile(TARGET, ["true"], file));
      expect(error instanceof RuntimeError && error.variant.kind === "Spawn").toBe(true);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a copy larger than the memory it may take passes both ways without being held", async () => {
    const dir = scratch();
    await within(dir, async (k3s) => {
      const file = join(dir, "backup.tar");
      const size = 64 * 1024 * 1024;
      Bun.gc(true);
      const before = process.memoryUsage().rss;
      const out = await k3s.execToFile(TARGET, ["head", "-c", String(size), "/dev/zero"], file);
      const back = await k3s.execFromFile(TARGET, ["sh", "-c", "wc -c; cat > /dev/null"], file);
      Bun.gc(true);
      const grown = process.memoryUsage().rss - before;
      expect(out.success() && back.success()).toBe(true);
      expect(statSync(file).size).toBe(size);
      expect(back.text()).toBe(String(size));
      expect(grown).toBeLessThan(size / 2);
    });
  });

  test("lastBytes keeps only the end of a long stream", async () => {
    const chunks = Array.from({ length: 40 }, (_, i) => new Uint8Array(1000).fill(i));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const kept = await lastBytes(stream, 2500);
    expect(kept.length).toBe(2500);
    expect(kept[0]).toBe(37);
    expect(kept[2499]).toBe(39);
    const short = await lastBytes(new Response("abc").body ?? new ReadableStream(), 2500);
    expect(new TextDecoder().decode(short)).toBe("abc");
  });
});

describe("volume removal", () => {
  test("removeVolumes deletes only the spec's claims, and nothing without volumes", async () => {
    const dir = scratch();
    await within(dir, async (k3s) => {
      await k3s.removeVolumes(spec());
      expect(calls(dir)).toEqual([
        "kubectl delete --kubeconfig /etc/k.yaml --namespace team persistentvolumeclaim -l " +
          "omzero.io/managed-by=omzero,omzero.io/service in (omz-files-data,omz-files-config) --ignore-not-found",
      ]);
      const bare = spec();
      bare.volumes = [];
      await k3s.removeVolumes(bare);
      expect(calls(dir)).toHaveLength(1);
      const signal = AbortSignal.abort(new Error("gone"));
      await expect(k3s.removeVolumes(spec(), { signal })).rejects.toThrow("gone");
      expect(calls(dir)).toHaveLength(1);
    });
  });
});
