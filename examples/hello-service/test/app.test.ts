import { describe, expect, test } from "bun:test";
import type { Notification, Person } from "@omegastar-zero/service-sdk";
import { createTestIssuer } from "@omegastar-zero/service-sdk/testing";

import { PAGE_PATH, createApp } from "../src/app";
import { openapi } from "../src/openapi";
import { memoryStore } from "../src/store";
import { embeddedUi } from "../src/ui";

const ADA = "00000000-0000-7000-8000-00000000000a";
const MARA = "00000000-0000-7000-8000-00000000000b";
const people: Record<string, Person> = {
  [ADA]: { id: ADA, name: "Ada Example", email: "ada@example.com" },
  [MARA]: { id: MARA, name: "Mara Okafor", email: "mara@example.com" },
};

function setup() {
  const issuer = createTestIssuer("hello");
  const sent: Notification[] = [];
  const logged: string[] = [];
  const app = createApp({
    store: memoryStore(),
    person: async (id) => {
      const found = people[id];
      if (!found) throw new Error("404");
      return found;
    },
    notify: async (n) => {
      sent.push(n);
      return { items: [] };
    },
    ui: embeddedUi({ "remoteEntry.js": Buffer.from("export {}").toString("base64") }),
    secret: "s3cret",
    verify: issuer.options,
    log: (line) => logged.push(line),
  });
  const as = (sub: string, permissions: string[], name = people[sub]?.name ?? "") => issuer.headers({ sub, name, permissions });
  const greet = (headers: Record<string, string>, body: unknown) =>
    app.request("/api/v1/hello/greetings", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, sent, logged, as, greet };
}

describe("hello-service", () => {
  test("greeting someone stores it and notifies them", async () => {
    const { app, sent, as, greet } = setup();
    const response = await greet(as(ADA, ["hello:read", "hello:greet"]), { to: MARA, message: "  Welcome aboard " });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ from_id: ADA, from_name: "Ada Example", to_id: MARA, to_name: "Mara Okafor", message: "Welcome aboard" });
    expect(sent).toEqual([{ to: [MARA], title: "Ada Example says hello", body: "Welcome aboard", url: PAGE_PATH, actor: ADA, thread: "hello" }]);
    const mine = (await (await app.request("/api/v1/hello/greetings", { headers: as(MARA, ["hello:read"]) })).json()) as {
      items: Array<{ message: string }>;
      caller: { id: string; email: string; name: string; type: string; permissions: string[] };
    };
    expect(mine.items.map((g) => g.message)).toEqual(["Welcome aboard"]);
    expect(mine.caller).toEqual({ id: MARA, email: "ada@example.com", name: "Mara Okafor", type: "user", permissions: ["hello:read"] });
  });

  test("people see their own greetings and admins see all", async () => {
    const { app, as, greet } = setup();
    await greet(as(ADA, ["hello:greet"]), { to: ADA, message: "to myself" });
    const list = async (who: string, permissions: string[]) =>
      ((await (await app.request("/api/v1/hello/greetings?limit=5", { headers: as(who, permissions) })).json()) as { items: unknown[] }).items.length;
    expect(await list(MARA, ["hello:read"])).toBe(0);
    expect(await list(ADA, ["hello:read"])).toBe(1);
    expect(await list(MARA, ["hello:admin"])).toBe(1);
  });

  test("without a signed caller or the permission the service refuses", async () => {
    const { app, sent, as, greet } = setup();
    expect((await app.request("/api/v1/hello/greetings")).status).toBe(401);
    const refused = await greet(as(MARA, ["hello:read"]), { to: ADA, message: "hi" });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toBe("this needs hello:greet");
    expect(sent).toEqual([]);
  });

  test("bad greetings and unknown people are refused", async () => {
    const { greet, as, sent } = setup();
    const greeter = as(ADA, ["hello:greet"]);
    for (const body of [{ to: MARA }, { to: MARA, message: " " }, { message: "hi" }, { to: MARA, message: "x".repeat(501) }]) {
      expect((await greet(greeter, body)).status).toBe(400);
    }
    expect((await greet(greeter, { to: "00000000-0000-7000-8000-0000000000ff", message: "hi" })).status).toBe(404);
    expect(sent).toEqual([]);
  });

  test("a failed notification still keeps the greeting", async () => {
    const issuer = createTestIssuer("hello");
    const logged: string[] = [];
    const app = createApp({
      store: memoryStore(),
      person: async () => people[MARA] as Person,
      notify: async () => {
        throw new Error("notify is off");
      },
      ui: new Map(),
      verify: issuer.options,
      log: (line) => logged.push(line),
    });
    const response = await app.request("/api/v1/hello/greetings", {
      method: "POST",
      headers: { ...issuer.headers({ permissions: ["hello:greet"] }), "content-type": "application/json" },
      body: JSON.stringify({ to: MARA, message: "hi" }),
    });
    expect(response.status).toBe(201);
    expect(logged).toEqual(["notification failed: notify is off"]);
  });

  test("the public ping, health, events, UI and API description", async () => {
    const { app, as, logged } = setup();
    expect(await (await app.request("/api/v1/hello/ping")).json()).toEqual({ pong: true, signed_in: false, secret_delivered: true });
    expect(await (await app.request("/api/v1/hello/ping", { headers: as(ADA, []) })).json()).toMatchObject({ signed_in: true });
    expect((await app.request("/healthz")).status).toBe(200);
    const event = await app.request("/omz/events", { method: "POST", body: JSON.stringify({ type: "person.created", person_id: MARA }) });
    expect(event.status).toBe(204);
    expect(logged).toEqual([`event person.created person=${MARA}`]);
    const entry = await app.request("/ui/remoteEntry.js");
    expect([entry.status, entry.headers.get("content-type"), await entry.text()]).toEqual([200, "text/javascript; charset=utf-8", "export {}"]);
    expect((await app.request("/ui/missing.js")).status).toBe(404);
    const doc = (await (await app.request("/openapi.json")).json()) as typeof openapi;
    const ids = Object.values(doc.paths).flatMap((item) => Object.values(item).map((op) => (op as { operationId?: string }).operationId));
    expect(ids).toEqual(["hello.greetings_list", "hello.greetings_create", undefined]);
  });
});
