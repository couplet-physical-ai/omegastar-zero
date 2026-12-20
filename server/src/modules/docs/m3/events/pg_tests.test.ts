import { describe, expect, test } from "bun:test";

import { NIL_UUID } from "../../../../core/index.ts";
import { type DocsEvent, publish } from "../../events.ts";
import { sleep } from "../../sync.ts";
import { ANA, BO, CHEN, person, RW, TestDb, user } from "../search/fixture.ts";
import { MAX_STREAMS_PER_PERSON, QUEUE } from "./streams.ts";

const QUIET = 300; // ms
const WAIT = 10_000; // ms
const TIMEOUT = 120_000; // ms

type Frame = [string, unknown] | null;

/**
 * A response body read chunk by chunk, like axum's `BodyDataStream`.
 * A read that outlives its wait stays pending and hands its chunk to the next call.
 * In Rust, a dropped `stream.next()` future left the chunk in the stream.
 */
interface Read {
  done: boolean;
  value?: Uint8Array | undefined;
}

interface Reader {
  read(): Promise<Read>;
  cancel(): Promise<void>;
}

class BodyStream {
  readonly #reader: Reader;
  #pending: Promise<Read> | null = null;

  constructor(body: ReadableStream<Uint8Array>) {
    this.#reader = body.getReader() as unknown as Reader;
  }

  /** The next chunk as text, `null` at the end, `"timeout"` when nothing arrives within `wait` ms. */
  async chunk(wait: number): Promise<string | null | "timeout"> {
    this.#pending ??= this.#reader.read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const elapsed = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), wait);
    });
    const got = await Promise.race([this.#pending, elapsed]);
    clearTimeout(timer);
    if (got === "timeout") {
      return "timeout";
    }
    this.#pending = null;
    return got.done || got.value === undefined ? null : new TextDecoder().decode(got.value);
  }

  /** Drops the stream (the client goes away). */
  async drop(): Promise<void> {
    await this.#reader.cancel();
  }
}

async function open(db: TestDb, who: string): Promise<BodyStream> {
  const response = await db.respond(user(who, RW), new Request("http://localhost/api/v1/docs/events"));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const stream = new BodyStream(response.body as ReadableStream<Uint8Array>);
  expect(await next(stream, WAIT)).toEqual(["ready", {}]);
  return stream;
}

// The next event (keepalive comments skipped), or null when nothing arrives within `wait`.
async function next(stream: BodyStream, wait: number): Promise<Frame> {
  for (;;) {
    const text = await stream.chunk(wait);
    if (text === null || text === "timeout") {
      return null;
    }
    let name: string | null = null;
    let payload: unknown = undefined;
    for (const line of text.split(/\r\n|\n|\r/)) {
      if (line.startsWith("event: ")) {
        name = line.slice("event: ".length);
      } else if (line.startsWith("data: ")) {
        payload = JSON.parse(line.slice("data: ".length));
      }
    }
    if (name !== null && payload !== undefined) {
      return [name, payload];
    }
  }
}

function pageEvent(page: string, space: string): DocsEvent {
  return { type: "page", page_id: page, space_id: space, op: "updated", content_rev: 2 };
}

function lost(p: string): Frame {
  return ["docs", { type: "access", page_id: p, space_id: null, my_level: null }];
}

/** The data of a frame that must be there. */
function data(frame: Frame): Record<string, unknown> {
  expect(frame).not.toBeNull();
  return (frame as [string, Record<string, unknown>])[1];
}

describe("events pg", () => {
  test(
    "frames reach only streams that can see them",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const opened: BodyStream[] = [];
      try {
        const eng = await db.space("ENG", [
          [person(ANA), 3],
          [person(BO), 1],
        ]);
        const anaOnly = await db.acl([[person(ANA), 3]]);
        const page = await db.page(eng, "Open", "");
        const secret = await db.pageIn(eng, anaOnly, null, ["Secret", ""]);
        const ana = await open(db, ANA);
        const bo = await open(db, BO);
        const chen = await open(db, CHEN);
        opened.push(ana, bo, chen);

        publish(db.state, pageEvent(page, NIL_UUID));
        const frame = { type: "page", page_id: page, space_id: eng.id, op: "updated", content_rev: 2 };
        expect(await next(ana, WAIT)).toEqual(["docs", frame]); // space named when sent
        expect(await next(bo, WAIT)).toEqual(["docs", frame]);
        publish(db.state, pageEvent(secret, eng.id));
        expect(data(await next(ana, WAIT))["page_id"]).toBe(secret);
        publish(db.state, { type: "space", space_id: eng.id, space_key: "ENG", op: "updated" });
        expect(data(await next(ana, WAIT))["type"]).toBe("space");
        expect(data(await next(bo, WAIT))["type"]).toBe("space"); // bo never heard the secret page
        publish(db.state, { type: "notification", person_id: BO, notification_id: null, unread_count: 4 });
        expect(await next(bo, WAIT)).toEqual([
          "docs",
          { type: "notification", notification_id: null, unread_count: 4 },
        ]);
        publish(db.state, {
          type: "comment",
          page_id: secret,
          comment_id: NIL_UUID,
          thread_id: NIL_UUID,
          op: "created",
        });
        expect(data(await next(ana, WAIT))["type"]).toBe("comment");
        publish(db.state, {
          type: "purged",
          space_id: eng.id,
          space_key: "ENG",
          page_id: secret,
          tree_rev: 7,
          viewers: [person(ANA)],
        });
        expect(await next(ana, WAIT)).toEqual([
          "docs",
          { type: "tree", space_id: eng.id, space_key: "ENG", page_id: secret, op: "deleted", tree_rev: 7 },
        ]);
        publish(db.state, {
          type: "tree",
          space_id: eng.id,
          space_key: "ENG",
          page_id: page,
          op: "deleted",
          tree_rev: 8,
        });
        publish(db.state, {
          type: "tree",
          space_id: eng.id,
          space_key: "ENG",
          page_id: page,
          op: "renamed",
          tree_rev: 9,
        });
        // a deleted frame with no viewers is one bare null to those told
        expect(await next(bo, WAIT)).toEqual(lost(page));
        expect(data(await next(bo, WAIT))["tree_rev"]).toBe(9);
        expect(await next(ana, WAIT)).toEqual(lost(page));
        expect(data(await next(ana, WAIT))["tree_rev"]).toBe(9);
        expect(await next(chen, QUIET)).toBeNull(); // chen sees nothing in ENG
        expect(await next(bo, QUIET)).toBeNull();

        await db.exec(`UPDATE omz.people SET active = false WHERE id = '${BO}'`);
        publish(db.state, pageEvent(page, eng.id));
        expect(data(await next(ana, WAIT))["type"]).toBe("page");
        expect(await next(bo, WAIT)).toEqual(lost(page)); // inactive people hear only their loss
        const spaceLost = { type: "access", page_id: null, space_id: eng.id, my_level: null };
        expect(await next(bo, WAIT)).toEqual(["docs", spaceLost]);
        expect(await next(bo, QUIET)).toBeNull();
      } finally {
        for (const stream of opened) {
          await stream.drop();
        }
        await db.close();
      }
    },
    TIMEOUT,
  );

  test(
    "streams are capped and slow ones resync",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const held: BodyStream[] = [];
      try {
        const eng = await db.space("ENG", [[person(ANA), 3]]);
        const page = await db.page(eng, "Open", "");
        for (let i = 0; i < MAX_STREAMS_PER_PERSON; i += 1) {
          held.push(await open(db, ANA));
        }
        const [status, body] = await db.get(user(ANA, RW), "/api/v1/docs/events");
        expect([status, (body as { error: { code: string } }).error.code]).toEqual([429, "docs_too_many_streams"]);
        await held.pop()?.drop();
        const slow = await open(db, ANA);
        held.push(slow);
        const [forbidden] = await db.get(user(ANA, []), "/api/v1/docs/events");
        expect(forbidden).toBe(403);
        for (let i = 0; i <= QUEUE; i += 1) {
          publish(db.state, pageEvent(page, eng.id));
        }
        await sleep(3000);
        expect(await next(slow, WAIT)).toEqual(["resync", {}]);
        publish(db.state, { type: "space", space_id: eng.id, space_key: "ENG", op: "marker" });
        // the queue was dropped at resync
        expect(data(await next(slow, WAIT))["op"]).toBe("marker");
      } finally {
        for (const stream of held) {
          await stream.drop();
        }
        await db.close();
      }
    },
    TIMEOUT,
  );
});
