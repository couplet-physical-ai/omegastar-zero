import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keptHint, type ModulesCommand, sourceBody, summary, toRequest } from "./modules_cmd.ts";

/** The JSON body of a request: `Payload::Json(body)`, nothing for a form or no body. */
function jsonBody(body: unknown): unknown {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "object" && "kind" in body) {
    const payload = body as { kind: string; value?: unknown };
    return payload.kind === "Json" ? payload.value : undefined;
  }
  return body;
}

function sent(command: ModulesCommand): [string, string, unknown] {
  const req = toRequest(command);
  return [req.method, req.uri, jsonBody(req.body)];
}

function pad(text: string, width: number): string {
  return text.padEnd(width);
}

  const secretCommand = (value: string | undefined, name: string): ModulesCommand =>
    value === undefined ? { kind: "Secret", id: "hello", name } : { kind: "Secret", id: "hello", name, value };

  const removeCommand = (purge: boolean): ModulesCommand => ({ kind: "Remove", id: "hello", purge });

describe("modules_cmd", () => {
  test("files go as manifests and the rest as sources", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-modules-cmd-"));
    try {
      const file = join(dir, "omz-module.json");
      writeFileSync(file, '{"id": "hello"}');
      expect(sourceBody(file)).toEqual({ manifest: { id: "hello" } });
      expect(sourceBody("ghcr.io/org/app:1")).toEqual({ source: "ghcr.io/org/app:1" });
      expect(sourceBody("https://example.com/omz-module.json")).toEqual({
        source: "https://example.com/omz-module.json",
      });
      expect(() => sourceBody("missing/omz-module.json")).toThrow();
      writeFileSync(file, "nope");
      expect(() => sourceBody(file)).toThrow(/is not JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reading commands send gets", () => {
    const cases: [ModulesCommand, string][] = [
      [{ kind: "List" }, "/api/v1/services"],
      [{ kind: "Get", id: "hello" }, "/api/v1/services/hello"],
      [{ kind: "Logs", id: "hello", lines: 50 }, "/api/v1/services/hello/logs?lines=50"],
    ];
    for (const [command, uri] of cases) {
      expect(sent(command)).toEqual(["GET", uri, undefined]);
    }
    for (const bad of ["", "a b", "../x"]) {
      expect(() => toRequest({ kind: "Get", id: bad })).toThrow();
    }
  });

  test("writing commands send their bodies", () => {
    const one = "/api/v1/services/hello";
    const cases: [ModulesCommand, string, string, unknown][] = [
      [{ kind: "Install", source: "img:1" }, "POST", "/api/v1/services", { source: "img:1" }],
      [{ kind: "Update", id: "hello" }, "PUT", one, {}],
      [{ kind: "Update", id: "hello", source: "img:2" }, "PUT", one, { source: "img:2" }],
      [{ kind: "Enable", id: "hello" }, "PATCH", one, { enabled: true }],
      [{ kind: "Disable", id: "hello" }, "PATCH", one, { enabled: false }],
    ];
    for (const [command, method, uri, body] of cases) {
      expect(sent(command)).toEqual([method, uri, body]);
    }
  });

  test("secrets go as one line", () => {
    expect(sent(secretCommand("k3y\r\n", "SIGNING_KEY"))).toEqual([
      "PUT",
      "/api/v1/services/hello/secrets/SIGNING_KEY",
      { value: "k3y" },
    ]);
    expect(() => toRequest(secretCommand(undefined, "SIGNING_KEY"))).toThrow();
    expect(() => toRequest(secretCommand("x", "BAD NAME"))).toThrow();
    expect(() => toRequest(secretCommand("x", ""))).toThrow();
  });

  test("remove purges only when asked", () => {
    expect(sent(removeCommand(false))[1]).toBe("/api/v1/services/hello");
    expect(sent(removeCommand(true))).toEqual(["DELETE", "/api/v1/services/hello?purge=true", undefined]);
  });

  test("a remove without purge names the command that deletes the kept data, on standard error", () => {
    expect(keptHint("hello", true)).toBeUndefined();
    expect(keptHint("hello", false)).toContain("omzero modules remove hello --purge");
  });

  test("summaries show one line per module", () => {
    const module = {
      id: "hello",
      version: "1.0.0",
      status: "running",
      enabled: true,
      detail: "left out: GET /healthz",
      operations: ["hello.greet", "hello.list"],
    };
    expect(summary(module)).toBe(
      `${pad("hello", 20)} ${pad("1.0.0", 12)} ${pad("running", 10)} on\nleft out: GET /healthz\noperations: hello.greet, hello.list`,
    );
    const off = { items: [{ id: "x", version: "2", status: "stopped", enabled: false }] };
    expect(summary(off)).toBe(`${pad("x", 20)} ${pad("2", 12)} ${pad("stopped", 10)} off`);
    expect(summary({ items: [] })).toBe("no service modules");
    expect(summary({ ok: true })).toBeUndefined();
    const bare = { id: "y", version: "1", status: "running", enabled: true, detail: "", operations: [] };
    expect(summary(bare)).toBe(`${pad("y", 20)} ${pad("1", 12)} ${pad("running", 10)} on`);
  });
});
