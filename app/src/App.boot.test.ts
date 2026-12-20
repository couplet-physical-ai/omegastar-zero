// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "./api/client";
import { webTransport } from "./api/transport";
import { boot } from "./App";

afterEach(() => useTransport(webTransport));

type Answer = { status: number; body?: unknown };

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A server that holds every request until the test answers it, and records the order they were sent in. */
function heldServer() {
  const sent: string[] = [];
  const waiting = new Map<string, (answer: Answer) => void>();
  useTransport({
    ...webTransport,
    request: (_method, path) => {
      sent.push(path);
      return new Promise((resolve) => {
        waiting.set(path, (answer) =>
          resolve({
            status: answer.status,
            contentType: "application/json",
            body: new TextEncoder().encode(answer.body === undefined ? "" : JSON.stringify(answer.body)),
          }),
        );
      });
    },
  });
  return {
    sent,
    async answer(path: string, answer: Answer) {
      await flush();
      const reply = waiting.get(path);
      if (!reply) throw new Error(`${path} was not asked for`);
      reply(answer);
      await flush();
    },
  };
}

const READY = { ok: true, version: "1", mode: "ready", services: { keycloak: "up", vaultwarden: "up", zulip: "up" } };
const ME = { id: "p1", email: "a@example.com", name: "A", roles: ["admin"] };
const error = (status: number, code: string) => ({ status, body: { error: { code, message: code, hint: "" } } });

describe("boot", () => {
  it("asks for health and the signed-in person at once, before either answers", async () => {
    const server = heldServer();
    const stage = boot();
    await flush();
    expect(server.sent.toSorted()).toEqual(["/api/me", "/healthz"]);
    await server.answer("/api/me", { status: 200, body: ME });
    await server.answer("/healthz", { status: 200, body: READY });
    expect(await stage).toMatchObject({ kind: "shell", me: { id: "p1" } });
  });

  it("opens setup when health says setup, whatever the person answer is", async () => {
    const server = heldServer();
    const stage = boot();
    await server.answer("/healthz", { status: 200, body: { ok: true, version: "1", mode: "setup" } });
    await server.answer("/api/me", error(401, "unauthorized"));
    expect(await stage).toMatchObject({ kind: "setup", host: { kind: "web" } });
  });

  it("waits while sign-in is starting, from health", async () => {
    const server = heldServer();
    const stage = boot();
    await server.answer("/healthz", { status: 200, body: { ok: true, version: "1", mode: "starting", services: { keycloak: "starting" } } });
    expect(await stage).toEqual({ kind: "starting" });
  });

  it("waits while the server is starting, from the person answer", async () => {
    const server = heldServer();
    const stage = boot();
    await server.answer("/api/me", error(503, "service_starting"));
    await server.answer("/healthz", { status: 200, body: READY });
    expect(await stage).toEqual({ kind: "starting" });
  });

  it("opens sign-in on a 401 from the person answer", async () => {
    const server = heldServer();
    const stage = boot();
    await server.answer("/api/me", error(401, "unauthorized"));
    await server.answer("/healthz", { status: 200, body: READY });
    await server.answer("/api/auth/providers", { status: 200, body: { password: true, google: false, passkey: false } });
    expect(await stage).toMatchObject({ kind: "login", providers: { password: true } });
  });

  it("fails on a health failure even when the person answer came back", async () => {
    const server = heldServer();
    const failure = boot().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    await server.answer("/api/me", { status: 200, body: ME });
    await server.answer("/healthz", error(500, "broken"));
    expect(await failure).toMatchObject({ status: 500, code: "broken" });
  });
});
