import { describe, expect, spyOn, test } from "bun:test";
import postgres from "postgres";

import { Actor, audit, jsonText, newId, nowTimestamp, USER_AGENT, uuidFromU128 } from "../../core/index.ts";
import { type Entry, dispatch, event, POST_LIMIT_MS, reportWaiting, serializeEvent } from "./events.ts";
import { ADA, harness, manifest, rawServer, round, running, settled } from "./pg/harness.ts";
import type { Manifest } from "./manifest.ts";
import * as store from "./store.ts";

/** Module `id`, subscribed to `person.created`. */
function subscribed(id: string): Manifest {
  return manifest(id, { events: { types: ["person.created"], webhook: "/omz/events" } });
}

/** Waits until `check` holds, asking every 25 ms for at most 4 seconds (the runner gives a test 5). */
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 4000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`still waiting: ${what}`);
    await Bun.sleep(25);
  }
}

/** Every line the server log writes while `run` runs. */
async function logged(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

function entry(action: string, target: string, data: unknown): Entry {
  return { id: uuidFromU128(1n), at: nowTimestamp(), action, target, data };
}

describe("events", () => {
  test("audit_entries_become_people_and_group_events", () => {
    const person = uuidFromU128(7n);
    const group = uuidFromU128(8n);
    const created = event(entry("people.create", `person:${person}`, { email: "a@example.com" }));
    if (created === null) throw new Error("people.create is an event");
    expect([created.type, created.person_id, created.group_id]).toEqual(["person.created", person, null]);
    expect((created.data as Record<string, unknown>)["email"]).toBe("a@example.com");
    for (const [action, kind] of [
      ["people.update", "person.updated"],
      ["people.email_primary", "person.updated"],
      ["people.deactivate", "person.deactivated"],
      ["people.delete", "person.deleted"],
    ] as const) {
      expect(event(entry(action, `person:${person}`, {}))?.type).toBe(kind);
    }
    for (const [action, kind] of [
      ["access.group.member_add", "group.member_added"],
      ["access.group.member_remove", "group.member_removed"],
    ] as const) {
      const found = event(entry(action, `group:${group}`, { user: person }));
      expect([found?.type, found?.person_id, found?.group_id]).toEqual([kind, person, group]);
    }
    const wire = JSON.parse(jsonText(serializeEvent(created))) as Record<string, unknown>;
    expect(wire["type"]).toBe("person.created");
    expect("group_id" in wire).toBe(false);
  });

  test("other_entries_are_not_events", () => {
    const person = uuidFromU128(7n);
    expect(event(entry("people.photo_upload", `person:${person}`, {}))).toBeNull();
    expect(event(entry("people.create", "nobody", {}))).toBeNull();
    expect(event(entry("people.create", `team:${person}`, {}))).toBeNull();
  });

  // TypeScript only: the webhook body is the JSON serde wrote, field for field.
  test("the_webhook_body_is_the_json_serde_wrote", () => {
    const group = uuidFromU128(8n);
    const found = event({
      id: uuidFromU128(1n),
      at: "2026-12-19T10:00:00.123456Z",
      action: "access.group.member_add",
      target: `group:${group.toUpperCase()}`,
      data: { user: "not a uuid" },
    });
    expect(jsonText(serializeEvent(found!))).toBe(
      `{"id":"${uuidFromU128(1n)}","type":"group.member_added","at":"2026-12-19T10:00:00.123456Z",` +
        `"person_id":null,"group_id":"${group}","data":{"user":"not a uuid"}}`,
    );
  });

  // TypeScript only: the webhook gets a POST from `.post(url).header(ACTOR_HEADER, token).json(event)`.
  // It includes the actor token, the `content-type` from `.json()`, the client's `user-agent`, and the serde JSON
  // body with its length. The HTTP library supplies the other header lines and their order.
  // A non-2xx response or a reset after connecting leaves the event for the next round.
  test("the_webhook_gets_the_post", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    let reply: string | null = "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\n\r\n";
    const raw = rawServer(() => reply);
    try {
      await running(h.state, subscribed("hello"), raw.port);
      const pool = h.state.db().pool();
      await round(h.state);
      const person = newId();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      await audit.record(pool, admin, "people.create", `person:${person}`, { email: "b@example.com" });
      await round(h.state);
      reply = null;
      await round(h.state);
      reply = "HTTP/1.1 204 No Content\r\n\r\n";
      await round(h.state);
      await round(h.state);
      expect(raw.requests.length, "a 500 and a reset leave the event for the next round, a 204 takes it").toBe(3);
      const sent = raw.requests[2] ?? "";
      const cut = sent.indexOf("\r\n\r\n");
      const body = sent.slice(cut + 4);
      const [line, ...fields] = sent.slice(0, cut).split("\r\n");
      expect(line).toBe("POST /omz/events HTTP/1.1");
      const headers = new Map<string, string[]>();
      for (const field of fields) {
        const colon = field.indexOf(":");
        const name = field.slice(0, colon).toLowerCase();
        headers.set(name, [...(headers.get(name) ?? []), field.slice(colon + 1).trim()]);
      }
      const token = headers.get("x-omz-actor")?.[0] ?? "";
      expect(token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
      expect(headers.get("x-omz-actor")).toEqual([token]);
      expect(headers.get("content-type")).toEqual(["application/json"]);
      expect(headers.get("user-agent")).toEqual([USER_AGENT]);
      expect(headers.get("host")).toEqual([`127.0.0.1:${raw.port}`]);
      expect(headers.get("content-length")).toEqual([String(Buffer.byteLength(body))]);
      const wire = JSON.parse(body) as Record<string, unknown>;
      expect(Object.keys(wire)).toEqual(["id", "type", "at", "person_id", "data"]);
      expect([wire["type"], wire["person_id"], wire["data"]]).toEqual([
        "person.created",
        person,
        { email: "b@example.com" },
      ]);
    } finally {
      raw.stop();
    }
    await temp.drop();
  }, 60_000);

  // Other databases of the cluster run short write transactions all the time, as the engines' databases do.
  // A transaction there that ends while a round reads the log must not hold back a change that committed before.
  test("a_change_goes_out_in_the_next_round_while_other_databases_are_busy", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    const busy = { on: true };
    const others = Array.from({ length: 8 }, async () => {
      const other = postgres(process.env["OMZ_TEST_DATABASE_URL"] ?? "", { max: 1, onnotice: () => {} });
      try {
        while (busy.on) {
          await other.begin(async (tx) => {
            await tx`SELECT pg_current_xact_id()`;
            await tx`SELECT pg_sleep(random() * 0.004)`;
          });
        }
      } finally {
        await other.end({ timeout: 5 });
      }
    });
    try {
      await running(h.state, subscribed("hello"), raw.port);
      const pool = h.state.db().pool();
      await dispatch(h.state);
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      const late: number[] = [];
      for (let change = 1; change <= 100; change += 1) {
        await audit.record(pool, admin, "people.create", `person:${newId()}`, { email: "b@example.com" });
        await dispatch(h.state);
        if (raw.requests.length !== change) late.push(change);
        while (raw.requests.length < change) await dispatch(h.state);
      }
      expect(late, "each change goes out in the round after it").toEqual([]);
    } finally {
      busy.on = false;
      await Promise.all(others);
      raw.stop();
    }
    await temp.drop();
  }, 60_000);

  // Audit ids are made before their transaction commits, so two changes can commit out of id order.
  // A round between the two commits must not move past the one still open.
  test("a_change_that_commits_after_a_newer_one_still_reaches_the_webhook", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    const people = (): unknown[] =>
      raw.requests.map((sent) => {
        const body = JSON.parse(sent.slice(sent.indexOf("\r\n\r\n") + 4)) as Record<string, unknown>;
        return body["person_id"];
      });
    try {
      const pool = h.state.db().pool();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      await running(h.state, subscribed("hello"), raw.port);
      await round(h.state);
      const first = newId();
      const second = newId();
      const held = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<void>();
      // The older id, in a transaction that stays open.
      const slow = pool.begin(async (tx) => {
        await audit.record(tx as never, admin, "people.create", `person:${first}`, {});
        opened.resolve();
        await held.promise;
      });
      await opened.promise;
      // The newer id commits first, and a round runs while the older one is still open.
      await audit.record(pool, admin, "people.create", `person:${second}`, {});
      await dispatch(h.state);
      expect(people(), "the newer entry waits for the older transaction").toEqual([]);
      held.resolve();
      await slow;
      await round(h.state);
      expect(people(), "both go out, in the order they committed").toEqual([first, second]);
    } finally {
      raw.stop();
    }
    await temp.drop();
  }, 60_000);

  // The warning only reports: the events still go out once the transaction ends.
  test("a_transaction_that_holds_events_back_for_a_minute_is_named_in_the_log", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const lines: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const pool = h.state.db().pool();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      const held = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<number>();
      const slow = pool.begin(async (tx) => {
        await audit.record(tx as never, admin, "people.create", `person:${newId()}`, {});
        const [row] = await tx.unsafe("SELECT pg_backend_pid() AS pid");
        opened.resolve(Number(row?.["pid"]));
        await held.promise;
      });
      const pid = await opened.promise;
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      const warned = (): string[] => lines.filter((line) => line.includes("wait for an open database transaction"));
      await reportWaiting(h.state, 0);
      await reportWaiting(h.state, 59_000);
      expect(warned(), "under a minute: nothing").toEqual([]);
      await reportWaiting(h.state, 61_000);
      await reportWaiting(h.state, 90_000);
      expect(warned().length, "a minute: once").toBe(1);
      expect(warned()[0]).toContain(`pid=${pid}`);
      await reportWaiting(h.state, 122_000);
      expect(warned().length, "then once a minute").toBe(2);
      held.resolve();
      await slow;
      await reportWaiting(h.state, 200_000);
      expect(warned().length, "nothing once it ended").toBe(2);
    } finally {
      spy.mockRestore();
    }
    await temp.drop();
  }, 60_000);

  // A module installed on v0.2.5 kept the id of the last entry it took, and goes on from there.
  test("a_module_from_v0_2_5_goes_on_from_the_id_it_kept", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    const people = (): unknown[] =>
      raw.requests.map((sent) => {
        const body = JSON.parse(sent.slice(sent.indexOf("\r\n\r\n") + 4)) as Record<string, unknown>;
        return body["person_id"];
      });
    try {
      const pool = h.state.db().pool();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      const taken = newId();
      const missed = newId();
      // Entries v0.2.5 wrote carry no transaction (0).
      const kept = await audit.record(pool, admin, "people.create", `person:${taken}`, {});
      await audit.record(pool, admin, "people.create", `person:${missed}`, {});
      await pool.unsafe("UPDATE omz.audit_log SET xact = '0'");
      // The row as v0.2.5 left it: the id it took last, and no position.
      await running(h.state, subscribed("hello"), raw.port);
      await pool.unsafe(
        "UPDATE omz.services_modules SET events_position = NULL, events_cursor = $2 WHERE id = $1",
        ["hello", kept],
      );
      const later = newId();
      await audit.record(pool, admin, "people.create", `person:${later}`, {});
      await round(h.state);
      expect(people()).toEqual([missed, later]);
      await round(h.state);
      expect(people(), "nothing goes out twice").toEqual([missed, later]);
    } finally {
      raw.stop();
    }
    await temp.drop();
  }, 60_000);

  // A module starts its events when it first runs, as its install or update ends.
  // So a change made right after the install reaches it.
  // The first dispatch round used to set the cursor, and lost the changes made before that round.
  test("a_change_made_right_after_the_install_reaches_the_webhook", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    const people = (): unknown[] =>
      raw.requests.map((sent) => {
        const body = JSON.parse(sent.slice(sent.indexOf("\r\n\r\n") + 4)) as Record<string, unknown>;
        return body["person_id"];
      });
    try {
      const pool = h.state.db().pool();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await running(h.state, subscribed("hello"), raw.port);
      const person = newId();
      await audit.record(pool, admin, "people.create", `person:${person}`, {});
      await round(h.state);
      await round(h.state);
      expect(people(), "the change right after the install goes out, the one before it does not").toEqual([person]);

      // Stopping and starting again keeps the cursor: what came while it was stopped goes out once it runs.
      await store.setStatus(pool, "hello", "stopped", "");
      const later = newId();
      await audit.record(pool, admin, "people.create", `person:${later}`, {});
      await round(h.state);
      await store.setStatus(pool, "hello", "running", "");
      await round(h.state);
      expect(people()).toEqual([person, later]);

      // A module without events has no cursor; an update that subscribes starts it when the module runs again.
      await store.del(pool, "hello");
      await running(h.state, manifest("quiet", { events: null }), raw.port);
      expect((await store.get(pool, "quiet")).events_position).toBeNull();
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await running(h.state, subscribed("quiet"), raw.port);
      const third = newId();
      await audit.record(pool, admin, "people.create", `person:${third}`, {});
      await round(h.state);
      expect(people()).toEqual([person, later, third]);
    } finally {
      raw.stop();
    }
    await temp.drop();
  }, 60_000);

  // Modules got their events one after another. A webhook that never answered held back every later module
  // for the client's 60 seconds, each round.
  test("a_webhook_that_does_not_answer_holds_back_only_its_own_module", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const hung = rawServer(() => "");
    const fast = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    let sending: Promise<void> | undefined;
    try {
      const pool = h.state.db().pool();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      // The module that does not answer comes first in id order.
      await running(h.state, subscribed("aaa"), hung.port);
      await running(h.state, subscribed("hello"), fast.port);
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await settled(h.state);
      sending = dispatch(h.state);
      await until(() => fast.requests.length === 1 && hung.requests.length === 1, "both modules got the event");
      hung.stop();
      await sending;
      await dispatch(h.state);
      expect(fast.requests.length, "the module that answered got it once").toBe(1);
    } finally {
      hung.stop();
      fast.stop();
      await sending?.catch(() => undefined);
    }
    await temp.drop();
  });

  // The client's default of 60 seconds applied to each post.
  test("each_event_post_has_a_time_limit_of_its_own", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    const http = h.state.http();
    const fetch = http.fetch.bind(http);
    const limits: (number | undefined)[] = [];
    const spy = spyOn(http, "fetch").mockImplementation((url, init) => {
      limits.push(init?.timeoutMs);
      return fetch(url, init);
    });
    try {
      const pool = h.state.db().pool();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      await running(h.state, subscribed("hello"), raw.port);
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await settled(h.state);
      await dispatch(h.state);
      expect(raw.requests.length).toBe(1);
      expect(limits).toEqual([POST_LIMIT_MS]);
      expect(POST_LIMIT_MS).toBeLessThanOrEqual(10_000);
    } finally {
      spy.mockRestore();
      raw.stop();
    }
    await temp.drop();
  });

  // A webhook that did not take an event was logged at debug only, so a module's events stopped unnoticed.
  // Logging it each round would repeat the line every five seconds.
  test("a_webhook_that_stops_taking_events_is_logged_once_each_time", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    // The webhook's answers in turn: it refuses three times, takes the first event, then refuses the second.
    const heads = [500, 500, 500, 204, 503, 503].map((status) =>
      status === 204 ? "HTTP/1.1 204 No Content\r\n\r\n" : `HTTP/1.1 ${status} No\r\ncontent-length: 0\r\n\r\n`,
    );
    const raw = rawServer(() => heads[raw.requests.length - 1] ?? null);
    try {
      const pool = h.state.db().pool();
      const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
      await running(h.state, subscribed("hello"), raw.port);
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await settled(h.state);
      const lines = await logged(async () => {
        for (let turn = 0; turn < 5; turn += 1) await dispatch(h.state);
      });
      const warned = lines.filter((line) => line.includes("WARN") && line.includes("module=hello"));
      expect(warned.length, "once when it stopped, once when it stopped again").toBe(2);
      expect(warned[0]).toContain("Ok(500)");
      expect(warned[1]).toContain("Ok(503)");
      expect(lines.filter((line) => line.includes("INFO") && line.includes("module=hello")).length).toBe(1);
      expect(raw.requests.length, "each round tried again; the round that took the first also sent the second").toBe(6);
    } finally {
      raw.stop();
    }
    await temp.drop();
  });
});
