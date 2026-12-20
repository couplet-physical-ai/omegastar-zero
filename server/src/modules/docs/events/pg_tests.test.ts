import { describe, expect, test } from "bun:test";

import { type Actor } from "../../../core/index.ts";
import { type DocsEvent, events } from "../events.ts";
import { create as createComment, resolve as resolveComment } from "../m3/comments/index.ts";
import { ANA, BO, RW, TestDb, person, user } from "../m3/search/fixture.ts";
import { type BroadcastReceiver, sleep, timeout } from "../sync.ts";

type Json = Record<string, unknown>;

function request(method: string, path: string, body: unknown | null): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === null ? null : JSON.stringify(body),
  });
}

type Seen = [string, string, string | null];

// Every event published so far, as (type, op, page or comment id).
function drain(rx: BroadcastReceiver<DocsEvent>): Seen[] {
  const seen: Seen[] = [];
  for (;;) {
    const got = rx.tryRecv();
    if (!got.ok) return seen;
    const event = got.value;
    switch (event.type) {
      case "tree":
        seen.push(["tree", event.op, event.page_id]);
        break;
      case "page":
        seen.push(["page", event.op, event.page_id]);
        break;
      case "comment":
        seen.push(["comment", event.op, event.comment_id]);
        break;
      case "space":
        seen.push(["space", event.op, null]);
        break;
      case "purged":
        seen.push(["purged", "deleted", event.page_id]);
        break;
      case "notification":
        seen.push(["notification", "", null]);
        break;
    }
  }
}

async function ok(db: TestDb, req: Request): Promise<Json> {
  const at = `${req.method} ${new URL(req.url).pathname}${new URL(req.url).search}`;
  const [status, body] = await db.call(user(ANA, RW), req);
  expect(status >= 200 && status < 300, `${at}: ${status} ${JSON.stringify(body)}`).toBe(true);
  return body as Json;
}

function id(body: Json): string {
  return body["id"] as string;
}

async function send(db: TestDb, method: string, path: string, body: unknown | null): Promise<Json> {
  return ok(db, request(method, path, body));
}

async function pageWrites(db: TestDb, rx: BroadcastReceiver<DocsEvent>): Promise<string> {
  const created = { space_key: "ENG", title: "Plan" };
  const page = id(await send(db, "POST", "/api/v1/docs/pages", created));
  expect(drain(rx)).toEqual([["tree", "created", page]]);
  const at = `/api/v1/docs/pages/${page}`;
  const rename = { title: "Plan B" };
  await send(db, "PATCH", at, rename);
  expect(drain(rx)).toEqual([
    ["tree", "renamed", page],
    ["page", "meta", page],
  ]);
  const refused = request("PATCH", at, rename);
  const [status] = await db.call(user(BO, RW) as Actor, refused);
  expect(status).toBe(403);
  expect(drain(rx)).toEqual([]); // a refused write publishes nothing
  const copy = await send(db, "POST", `${at}/copy`, {});
  expect(drain(rx)).toEqual([["tree", "created", id(copy)]]);
  const space = { key: "OPS", name: "Ops" };
  await send(db, "POST", "/api/v1/docs/spaces", space);
  expect(drain(rx)).toEqual([["space", "created", null]]);
  const moved = { space_key: "OPS" };
  await send(db, "POST", `${at}/move`, moved);
  // the space it left and the one it entered
  expect(drain(rx)).toEqual([
    ["tree", "moved", page],
    ["tree", "moved", page],
  ]);
  return page;
}

async function trashWrites(db: TestDb, rx: BroadcastReceiver<DocsEvent>, page: string): Promise<void> {
  const at = `/api/v1/docs/pages/${page}`;
  await send(db, "DELETE", at, null);
  expect(drain(rx)).toEqual([["tree", "trashed", page]]);
  await send(db, "POST", `${at}/restore`, {});
  expect(drain(rx)).toEqual([["tree", "restored", page]]);
  await send(db, "DELETE", at, null);
  drain(rx);
  await send(db, "DELETE", `${at}/forever`, null);
  expect(drain(rx)).toEqual([["purged", "deleted", page]]);
}

async function spaceWrites(db: TestDb, rx: BroadcastReceiver<DocsEvent>): Promise<void> {
  const patch = { name: "Operations" };
  await send(db, "PATCH", "/api/v1/docs/spaces/OPS", patch);
  await send(db, "PATCH", "/api/v1/docs/spaces/OPS", patch);
  // an update that changes nothing publishes nothing
  expect(drain(rx)).toEqual([["space", "updated", null]]);
  await send(db, "DELETE", "/api/v1/docs/spaces/OPS?confirm=OPS", null);
  expect(drain(rx)).toEqual([["space", "deleted", null]]);
}

// The ops of every `page` event about `page` within `wait` ms.
async function pageOps(rx: BroadcastReceiver<DocsEvent>, page: string, wait: number): Promise<string[]> {
  const ops: string[] = [];
  for (;;) {
    const got = await timeout(wait, rx.recv());
    if (!got.ok || !got.value.ok) return ops;
    const event = got.value.value;
    if (event.type === "page" && event.page_id === page) {
      ops.push(event.op);
    }
  }
}

describe("events pg_tests", () => {
  test("each tree page and space write publishes its event after commit", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      await db.space("ENG", [
        [person(ANA), 4],
        [person(BO), 1],
      ]);
      const rx = events(db.state).subscribe();
      const page = await pageWrites(db, rx);
      await trashWrites(db, rx, page);
      await spaceWrites(db, rx);
    } finally {
      await db.close();
    }
  });

  test("comment and reaction writes publish comment and page events", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 4]]);
      const page = await db.page(eng, "Plan", "words");
      const rx = events(db.state).subscribe();
      const ana = await db.caller(ANA, RW);
      const comment = (
        await createComment(db.state, ana, page, {
          id: null,
          kind: null,
          body: "first",
          parent_id: null,
          anchor: null,
        })
      ).id;
      await resolveComment(db.state, ana, comment);
      await resolveComment(db.state, ana, comment);
      const react = { target_kind: "comment", target_id: comment, emoji: "+1" };
      await ok(db, request("PUT", "/api/v1/docs/reactions", react));
      await ok(db, request("PUT", "/api/v1/docs/reactions", react));
      const onPage = { target_kind: "page", target_id: page, emoji: "+1" };
      await ok(db, request("PUT", "/api/v1/docs/reactions", onPage));
      await ok(db, request("DELETE", `/api/v1/docs/comments/${comment}`, null));
      // a repeat that changes nothing publishes nothing
      expect(drain(rx)).toEqual([
        ["comment", "created", comment],
        ["comment", "resolved", comment],
        ["comment", "reaction", comment],
        ["page", "reaction", page],
        ["comment", "deleted", comment],
      ]);
    } finally {
      await db.close();
    }
  });

  test("a named version and a landed restore each publish a version event", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 4]]);
      const page = await db.page(eng, "Plan", "first words");
      const rx = events(db.state).subscribe();
      const at = `/api/v1/docs/pages/${page}/versions`;
      await send(db, "POST", at, { label: "one" });
      expect(drain(rx)).toEqual([["page", "version", page]]);
      const edit = { format: "markdown", content: "other words", overwrite: true };
      const content = `/api/v1/docs/pages/${page}/content`;
      await send(db, "PUT", content, edit);
      drain(rx);
      await sleep(500);
      drain(rx);
      await send(db, "POST", `${at}/1/restore`, null);
      const ops = await pageOps(rx, page, 2000);
      expect(ops.filter((op) => op === "version").length, JSON.stringify(ops)).toBe(1);
    } finally {
      await db.close();
    }
  }, 30_000);
});
