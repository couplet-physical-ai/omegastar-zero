#!/usr/bin/env bun
// people.delete and a person's Drive files. Without `receiver` the delete answers exactly as v0.2.5 did
// (the parity golden's 204 with no body), whatever Drive's state. The files are never lost: they go to the admin
// doing the delete when Drive can. Else they wait as a pending hand-over that an admin hands over or discards later.
// With `receiver`, the receiver's errors (400, 409, 502) stop the delete and nothing is deleted.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Actor, type AppState, type Authenticator, Config, Secret } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { setConnector } from "./context.ts";
import { FakeEngine } from "./fake-engine.ts";
import { spec } from "./index.ts";
import { errors } from "./model.ts";

const ADA = "01a2911e-3000-7000-8000-00000000000a";
const BEN = "01a2911e-3000-7000-8000-00000000000b";
const MEMBER = ["drive:read", "drive:write", "drive:share_public", "notify:read"];
const PEOPLE: Record<string, { name: string; roles: string[] }> = {
  [ADA]: { name: "Ada Example", roles: ["admin"] },
  [BEN]: { name: "Ben Example", roles: MEMBER },
};
/** Leavers, one per case: each used Drive (has a file) unless noted. */
const LEAVERS: Record<string, string> = {
  on: "Lee On",
  off: "Lee Off",
  missing: "Lee Missing",
  never: "Lee Never",
  failing: "Lee Failing",
  named: "Lee Named",
  starting: "Lee Starting",
  keyed: "Lee Keyed",
  retried: "Lee Retried",
};
const leaverId = (key: string) => `01a2911e-3000-7000-8000-0000000001${Object.keys(LEAVERS).indexOf(key).toString().padStart(2, "0")}`;

const byHeader: Authenticator = (_state, headers) => {
  const who = headers.get("x-as");
  if (who === null) return Promise.resolve(Actor.anonymous());
  // A caller that is no person, as an automation with the server's own rights.
  if (who === "root") return Promise.resolve(Actor.localRoot());
  const person = PEOPLE[who];
  const roles = person?.roles ?? MEMBER;
  return Promise.resolve(Actor.user({ id: who, email: `${who}@example.com`, roles }));
};

/** The answer v0.2.5 gives a successful people.delete, from the parity golden. */
function goldenDelete(): { status: number } {
  const golden = JSON.parse(readFileSync(join(import.meta.dir, "../../../../tests/parity/golden/openapi.json"), "utf8")) as {
    paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  };
  const responses = Object.keys(golden.paths["/api/v1/people/{id}"]?.["delete"]?.responses ?? {});
  const ok = responses.filter((code) => code.startsWith("2"));
  expect(ok).toEqual(["204"]);
  return { status: Number(ok[0]) };
}

/** A fake Keycloak with what people.delete asks of it. */
function fakeKeycloak(): { url: string; deleted: string[]; failOnce: Set<string>; stop: () => void } {
  const deleted: string[] = [];
  const failOnce = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path.endsWith("/protocol/openid-connect/token")) return Response.json({ access_token: "t", expires_in: 3600 });
      if (request.method === "GET" && /\/users\/[^/]+\/role-mappings\/realm\/composite$/u.test(path)) return Response.json([{ id: "m", name: "member" }]);
      const user = /\/admin\/realms\/omz\/users\/([^/]+)$/u.exec(path);
      if (request.method === "DELETE" && user) {
        if (failOnce.delete(user[1] ?? "")) return new Response("down", { status: 500 });
        deleted.push(user[1] ?? "");
        return new Response(null, { status: 204 });
      }
      return Response.json([], { status: request.method === "GET" ? 200 : 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/kc`, deleted, failOnce, stop: () => void server.stop(true) };
}

const skip = process.env["OMZ_TEST_DATABASE_URL"] === undefined;
let temp: TempDb | null;
let state: AppState;
let engine: FakeEngine;
let app: ReturnType<typeof moduleApp>;
let keycloak: ReturnType<typeof fakeKeycloak>;

async function ask(as: string, method: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  const init: RequestInit & { headers: Record<string, string> } = { method, headers: { "x-as": as } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await app.request(path, init);
  const text = await res.text();
  let json: any = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

async function useDrive(person: string, file: string): Promise<void> {
  const body = new FormData();
  body.append("file", new Blob([`${file} bytes`]));
  body.append("name", file);
  expect((await ask(person, "POST", "/api/v1/drive/files", body)).status).toBe(201);
}

const pending = async () => (await ask(ADA, "GET", "/api/v1/drive/handovers?status=pending")).json.items as any[];
const stillThere = async (person: string) => (await state.db().sql.unsafe("SELECT 1 FROM omz.people WHERE id = $1", [person])).length === 1;

describe.skipIf(skip)("people.delete and Drive files", () => {
  beforeAll(async () => {
    temp = await TempDb.create();
    if (temp === null) throw new Error("OMZ_TEST_DATABASE_URL is not set");
    keycloak = fakeKeycloak();
    const config = Config.default();
    config.keycloak = { url: keycloak.url, adminUser: "test-admin", adminPassword: new Secret("test-password") };
    state = testState([peopleSpec(), notifySpec(), spec()], { config, authenticator: byHeader });
    await state.attachDb(await temp.connect());
    engine = new FakeEngine();
    const everyone: [string, string][] = [...Object.entries(PEOPLE).map(([id, p]) => [id, p.name] as [string, string]), ...Object.entries(LEAVERS).map(([key, name]) => [leaverId(key), name] as [string, string])];
    for (const [id, name] of everyone) {
      await state.db().sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, `${id}@example.com`, name]);
      engine.names.set(id, { name, email: null });
    }
    setConnector(() => Promise.resolve(engine));
    app = moduleApp(state, [peopleSpec(), spec()]);
    for (const key of Object.keys(LEAVERS)) if (key !== "never") await useDrive(leaverId(key), `${key}.txt`);
  });

  afterAll(async () => {
    setConnector(null);
    keycloak?.stop();
    await state?.db().close();
    await temp?.drop();
    temp = null;
  });

  test("no receiver, Drive running: the v0.2.5 answer, and the files go to the admin doing it", async () => {
    const golden = goldenDelete();
    const answer = await ask(ADA, "DELETE", `/api/v1/people/${leaverId("on")}`);
    expect([answer.status, answer.text]).toEqual([golden.status, ""]);
    const mine = (await ask(ADA, "GET", "/api/v1/drive/handovers")).json.items;
    expect(mine.map((h: any) => [h.status, h.leaver_name, h.folder_name])).toEqual([["open", "Lee On", "Lee On"]]);
    expect(await stillThere(leaverId("on"))).toBe(false);
  });

  test("no receiver, Drive off: the v0.2.5 answer, the files kept as a pending hand-over, handed over later", async () => {
    setConnector(() => Promise.reject(errors.off()));
    const answer = await ask(ADA, "DELETE", `/api/v1/people/${leaverId("off")}`);
    setConnector(() => Promise.resolve(engine));
    expect([answer.status, answer.text]).toEqual([goldenDelete().status, ""]);
    expect(await stillThere(leaverId("off"))).toBe(false);
    const waiting = (await pending()).find((h) => h.leaver_id === leaverId("off"));
    expect([waiting?.status, waiting?.receiver_id, waiting?.reason]).toEqual(["pending", null, "Drive was turned off."]);
    // Only admins see or hand over pending ones.
    expect((await ask(BEN, "GET", "/api/v1/drive/handovers?status=pending")).status).toBe(403);
    expect((await ask(BEN, "POST", `/api/v1/drive/handovers/${waiting.id}/assign`, { receiver: BEN })).status).toBe(403);
    // Handed to Ben later: the named folder shows first in his drive.
    const bad = await ask(ADA, "POST", `/api/v1/drive/handovers/${waiting.id}/assign`, { receiver: leaverId("off") });
    expect([bad.status, bad.json.error.code]).toEqual([400, "drive_receiver_invalid"]);
    const given = await ask(ADA, "POST", `/api/v1/drive/handovers/${waiting.id}/assign`, { receiver: `${BEN}@example.com` });
    expect([given.status, given.json.status, given.json.receiver_id, given.json.folder_name]).toEqual([200, "open", BEN, "Lee Off"]);
    const top = (await ask(BEN, "GET", "/api/v1/drive/items")).json.items[0];
    expect([top.name, top.handover?.from_name]).toEqual(["Lee Off", "Lee Off"]);
    const inside = (await ask(BEN, "GET", `/api/v1/drive/items?parent_id=${encodeURIComponent(top.id)}`)).json.items.map((i: any) => i.name);
    expect(inside).toEqual(["off.txt"]);
    expect((await ask(ADA, "POST", `/api/v1/drive/handovers/${waiting.id}/assign`, { receiver: BEN })).status).toBe(409);
  });

  test("no receiver, Drive not installed: the v0.2.5 answer; someone Drive saw is kept, someone it never saw leaves nothing", async () => {
    setConnector(() => Promise.reject(errors.notInstalled()));
    const kept = await ask(ADA, "DELETE", `/api/v1/people/${leaverId("missing")}`);
    const none = await ask(ADA, "DELETE", `/api/v1/people/${leaverId("never")}`);
    setConnector(() => Promise.resolve(engine));
    expect([kept.status, kept.text, none.status, none.text]).toEqual([204, "", 204, ""]);
    const waiting = await pending();
    expect(waiting.find((h) => h.leaver_id === leaverId("missing"))?.reason).toBe("Drive was not installed.");
    expect(waiting.some((h) => h.leaver_id === leaverId("never"))).toBe(false);
  });

  test("no receiver, the engine failing: the v0.2.5 answer, the files kept; discarding removes the leaver's drive", async () => {
    const real = engine.handOver.bind(engine);
    engine.handOver = () => Promise.reject(new Error("engine broke"));
    let answer;
    try {
      answer = await ask(ADA, "DELETE", `/api/v1/people/${leaverId("failing")}`);
    } finally {
      engine.handOver = real;
    }
    expect([answer.status, answer.text]).toEqual([204, ""]);
    const waiting = (await pending()).find((h) => h.leaver_id === leaverId("failing"));
    expect(waiting?.reason).toBe("The file engine failed.");
    const space = waiting.drive_id as string;
    expect(engine.spaces.has(space)).toBe(true);
    expect((await ask(ADA, "DELETE", `/api/v1/drive/handovers/${waiting.id}`)).status).toBe(204);
    expect(engine.spaces.has(space)).toBe(false);
    expect((await pending()).some((h) => h.leaver_id === leaverId("failing"))).toBe(false);
    // The pending one from Drive not installed can be discarded too, finding the drive through the engine.
    const missing = (await pending()).find((h) => h.leaver_id === leaverId("missing"));
    expect((await ask(ADA, "DELETE", `/api/v1/drive/handovers/${missing.id}`)).status).toBe(204);
  });

  test("no receiver, Drive starting: the v0.2.5 answer, the files kept as a pending hand-over", async () => {
    setConnector(() => Promise.reject(errors.notReady()));
    const answer = await ask(ADA, "DELETE", `/api/v1/people/${leaverId("starting")}`);
    setConnector(() => Promise.resolve(engine));
    expect([answer.status, answer.text]).toEqual([goldenDelete().status, ""]);
    expect((await pending()).find((h) => h.leaver_id === leaverId("starting"))?.reason).toBe("Drive was starting.");
  });

  test("no receiver, a caller that is no person: the v0.2.5 answer, the files kept as a pending hand-over", async () => {
    const answer = await ask("root", "DELETE", `/api/v1/people/${leaverId("keyed")}`);
    expect([answer.status, answer.text]).toEqual([goldenDelete().status, ""]);
    const waiting = (await pending()).find((h) => h.leaver_id === leaverId("keyed"));
    expect([waiting?.reason, waiting?.created_by]).toEqual(["Nobody was named to receive the files.", null]);
    // Hand-overs that happened are listed without status; pending ones only with status=pending.
    const happened = (await ask(ADA, "GET", "/api/v1/drive/handovers?all=true")).json.items;
    expect(happened.every((h: any) => h.status === "open")).toBe(true);
  });

  test("a retried delete with a receiver hands over once and still deletes", async () => {
    const leaver = leaverId("retried");
    keycloak.failOnce.add(leaver);
    const first = await ask(ADA, "DELETE", `/api/v1/people/${leaver}?receiver=${BEN}`);
    expect(first.status).toBe(502);
    expect(await stillThere(leaver)).toBe(true);
    const again = await ask(ADA, "DELETE", `/api/v1/people/${leaver}?receiver=${BEN}`);
    expect([again.status, again.text]).toEqual([204, ""]);
    expect(await stillThere(leaver)).toBe(false);
    const theirs = (await ask(BEN, "GET", "/api/v1/drive/handovers")).json.items.filter((h: any) => h.leaver_id === leaver);
    expect(theirs.map((h: any) => h.folder_name)).toEqual(["Lee Retried"]);
    const folder = (await ask(BEN, "GET", "/api/v1/drive/items")).json.items.find((i: any) => i.name === "Lee Retried");
    const inside = (await ask(BEN, "GET", `/api/v1/drive/items?parent_id=${encodeURIComponent(folder.id)}`)).json.items.map((i: any) => i.name);
    expect(inside).toEqual(["retried.txt"]);
  });

  test("with a receiver: 400 for one who cannot receive, 409 with Drive off, 502 when the engine fails; nothing deleted", async () => {
    const leaver = leaverId("named");
    const self = await ask(ADA, "DELETE", `/api/v1/people/${leaver}?receiver=${leaver}`);
    expect([self.status, self.json.error.code, Object.keys(self.json.error.fields ?? {})]).toEqual([400, "drive_receiver_invalid", ["receiver"]]);
    setConnector(() => Promise.reject(errors.off()));
    const off = await ask(ADA, "DELETE", `/api/v1/people/${leaver}?receiver=${BEN}`);
    setConnector(() => Promise.resolve(engine));
    expect([off.status, off.json.error.code]).toEqual([409, "drive_off"]);
    const real = engine.handOver.bind(engine);
    engine.handOver = () => Promise.reject(new Error("engine broke"));
    let failed;
    try {
      failed = await ask(ADA, "DELETE", `/api/v1/people/${leaver}?receiver=${BEN}`);
    } finally {
      engine.handOver = real;
    }
    expect([failed.status, failed.json.error.code]).toEqual([502, "drive_handover_failed"]);
    expect(await stillThere(leaver)).toBe(true);
    expect(keycloak.deleted.includes(leaver)).toBe(false);
    const done = await ask(ADA, "DELETE", `/api/v1/people/${leaver}?receiver=${BEN}`);
    expect([done.status, done.text]).toEqual([204, ""]);
    expect((await ask(BEN, "GET", "/api/v1/drive/items")).json.items.map((i: any) => i.name)).toContain("Lee Named");
  });
});
