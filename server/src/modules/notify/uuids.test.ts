// Serde accepts simple, braced, URN and uppercase UUID text in request bodies.
// The handler returns canonical hyphenated lowercase UUIDs, so `notify.send` deduplicates every form for one person.
// Core's `uuid()` builder also returns canonical text for `person_id`.

import { expect, test } from "bun:test";

import { Actor } from "../../core/index.ts";
import { moduleApp } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { addPerson, Fixture, member } from "./notify.test.ts";

const TIMEOUT_MS = 60_000;

function call(fx: Fixture, actor: Actor, method: string, uri: string, body: string): Promise<Response> {
  const headers = { "x-test-actor": JSON.stringify(actor.data), "content-type": "application/json" };
  return Promise.resolve(moduleApp(fx.state, [spec()]).request(uri, { method, headers, body }));
}

test(
  "uuids_in_any_form_are_one_canonical_uuid",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const person = Bun.randomUUIDv7();
      await addPerson(fx, person, "Ada Lovelace");
      const sender = Actor.apiKey({ key_id: Bun.randomUUIDv7(), owner: Bun.randomUUIDv7(), scopes: ["notify:send"] });
      const forms = [person.toUpperCase(), `{${person}}`, `urn:uuid:${person}`, person.replaceAll("-", "")];
      const body = JSON.stringify({ to: forms, title: "Hi", url: "/x", actor: person.toUpperCase() });
      const response = await call(fx, sender, "POST", "/api/v1/notify/send", body);
      expect(response.status).toBe(200);
      const sent = (await response.json()) as { items: { person_id: string; id: string }[] };
      expect(sent.items.map((item) => item.person_id)).toEqual([person]);
      const id = sent.items[0]?.id as string;
      const rows = await fx
        .pool()
        .unsafe<{ actor_id: string }[]>("SELECT actor_id::text AS actor_id FROM omz.notify_inbox WHERE id = $1", [id]);
      expect(rows[0]?.actor_id).toBe(person);
      const read = await call(fx, member(person), "POST", "/api/v1/notify/inbox/read", JSON.stringify({ ids: [id.toUpperCase()] }));
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({ unread_count: 0 });
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);
