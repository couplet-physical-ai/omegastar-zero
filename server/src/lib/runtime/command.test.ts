import { describe, expect, test } from "bun:test";

import { Output, args, label, logText, output, run, tail } from "./command.ts";
import { RuntimeError } from "./error.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("command", () => {
  test("logs keep every line the runtime gave", () => {
    const out = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const text = logText(bytes(`${out}\n`), bytes("warn\n"));
    expect(text.split("\n").length).toBe(41);
    expect(text.startsWith("line 1\n")).toBe(true);
    expect(text.endsWith("line 40\nwarn")).toBe(true);
  });

  test("labels name the subcommand and never the arguments", () => {
    const k3s = "/usr/local/bin/k3s";
    expect(label(k3s, args(["ctr", "-e", "X=secret"]))).toBe("k3s ctr");
    expect(label(k3s, args(["kubectl", "-i", "exec", "--namespace", "omz"]))).toBe("k3s kubectl exec");
    expect(label(k3s, args(["crictl", "pull", "image:1"]))).toBe("k3s crictl pull");
    expect(label(k3s, args(["kubectl", "-n"]))).toBe("k3s kubectl");
    expect(label(k3s, args(["-n"]))).toBe("k3s");
    expect(label("/", [])).toBe("command");
  });

  test("the tail keeps the last twelve lines", () => {
    const text = Array.from({ length: 20 }, (_, i) => String(i + 1)).join("\n");
    expect(tail(bytes(text)).split("\n").length).toBe(12);
    expect(tail(bytes(text)).startsWith("9\n")).toBe(true);
    expect(tail(bytes("  one \n"))).toBe("one");
  });

  test("output reports success and text", () => {
    const out = new Output({ code: 0, stdout: bytes(" ok \n"), stderr: new Uint8Array() });
    expect(out.success()).toBe(true);
    expect(out.text()).toBe("ok");
    expect(new Output({ ...out, code: 1 }).success()).toBe(false);
    expect(new Output({ ...out, code: undefined }).success()).toBe(false);
  });

  test("commands get their input and fail with their errors", async () => {
    const sh = "/bin/sh";
    const echoed = await run(sh, args(["-c", "cat"]), bytes("piped"), 5000);
    expect(echoed).toBe("piped");
    const failed = await run(sh, args(["-c", "echo bad >&2; exit 4"]), undefined, 5000).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed instanceof RuntimeError && failed.variant.kind === "Failed" && failed.variant.output === "bad").toBe(
      true,
    );
    const slow = await output(sh, args(["-c", "sleep 5"]), undefined, 50).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(slow instanceof RuntimeError && slow.variant.kind === "Timeout").toBe(true);
    const missing = await output("/nonexistent/tool", [], undefined, 5000).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(missing instanceof RuntimeError && missing.variant.kind === "Spawn").toBe(true);
  });
});

describe("command cancellation", () => {
  test("an aborted signal kills the command, as a dropped tokio future did", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = output("sleep", ["30"], undefined, 60_000, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("caller gave up")), 100);
    await expect(pending).rejects.toThrow("caller gave up");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a signal aborted before the call fails at once", async () => {
    const signal = AbortSignal.abort(new Error("already"));
    await expect(output("true", [], undefined, 1_000, { signal })).rejects.toThrow("already");
  });
});
