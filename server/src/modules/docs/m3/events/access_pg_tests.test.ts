import { describe, expect, test } from "bun:test";

import { type Actor, type AppState, Config, OmzError } from "../../../../core/index.ts";
import { type DocsEvent, publish } from "../../events.ts";
import { parseUuid } from "../../http.ts";
import { sleep } from "../../sync.ts";
import { ANA, BO, CHEN, person, RW, TestDb, user } from "../search/fixture.ts";
import { RevalidateEvery } from "./index.ts";

const QUIET = 300; // ms
const WAIT = 10_000; // ms
const EVERY = 200; // ms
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


// `Test <person id>` is that person with read and write; any other credential is refused.
function testAuth(_state: AppState, headers: Headers): Promise<Actor> {
  const value = headers.get("authorization");
  const id = value?.startsWith("Test ") === true ? value.slice("Test ".length) : null;
  const parsed = id === null ? null : parseUuid(id);
  if (parsed === null || !parsed.ok) {
    return Promise.reject(OmzError.unauthorized());
  }
  return Promise.resolve(user(parsed.uuid, RW));
}

async function open(db: TestDb, who: string, credential: string): Promise<BodyStream> {
  const request = new Request("http://localhost/api/v1/docs/events", { headers: { authorization: credential } });
  const response = await db.respond(user(who, RW), request);
  expect(response.status).toBe(200);
  const stream = new BodyStream(response.body as ReadableStream<Uint8Array>);
  expect((await next(stream, WAIT))?.[0]).toBe("ready");
  return stream;
}

async function next(stream: BodyStream, wait: number): Promise<Frame> {
  for (;;) {
    const text = await stream.chunk(wait);
    if (text === null || text === "timeout") {
      return null;
    }
    const lines = text.split(/\r\n|\n|\r/);
    const name = lines.find((line) => line.startsWith("event: "))?.slice("event: ".length);
    const payload = lines.find((line) => line.startsWith("data: "))?.slice("data: ".length);
    if (name !== undefined && payload !== undefined) {
      return [name, JSON.parse(payload)];
    }
  }
}

// True once the server ended the stream; false if it is still open after `WAIT`.
async function ended(stream: BodyStream): Promise<boolean> {
  for (;;) {
    const text = await stream.chunk(WAIT);
    if (text === null) {
      return true;
    }
    if (text === "timeout") {
      return false;
    }
  }
}

function docs(value: unknown): Frame {
  return ["docs", value];
}

function access(page: string | null, space: string | null, level: string | null): Frame {
  return docs({ type: "access", page_id: page, space_id: space, my_level: level });
}

function tree(space: string, page: string, op: string): DocsEvent {
  return { type: "tree", space_id: space, space_key: "ENG", page_id: page, op, tree_rev: 5 };
}

function pageEvent(page: string, space: string): DocsEvent {
  return { type: "page", page_id: page, space_id: space, op: "updated", content_rev: 2 };
}

/** The data of a frame that must be there. */
function data(frame: Frame): Record<string, unknown> {
  expect(frame).not.toBeNull();
  return (frame as [string, Record<string, unknown>])[1];
}

async function send(db: TestDb, method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const [status, answer] = await db.call(user(ANA, RW), request);
  expect(status >= 200 && status < 300, `${method} ${path}: ${status} ${JSON.stringify(answer)}`).toBe(true);
  return answer as Record<string, unknown>;
}

describe("events access pg", () => {
  test(
    "an access change tells each stream its new level or its loss once",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const opened: BodyStream[] = [];
      try {
        const eng = await db.space("ENG", [
          [person(ANA), 4],
          [person(BO), 1],
        ]);
        const openPage = await db.page(eng, "Open", "");
        const list = await db.acl([
          [person(ANA), 3],
          [person(BO), 1],
        ]);
        const narrow = await db.pageIn(eng, list, null, ["Narrow", ""]);
        const ana = await open(db, ANA, "");
        const bo = await open(db, BO, "");
        opened.push(ana, bo);
        publish(db.state, pageEvent(openPage, eng.id));
        publish(db.state, pageEvent(narrow, eng.id));
        for (let i = 0; i < 2; i += 1) {
          expect(data(await next(bo, WAIT))["type"]).toBe("page");
          expect(data(await next(ana, WAIT))["type"]).toBe("page");
        }

        await db.exec(
          `UPDATE omz.docs_acl_grants SET level = 3 WHERE acl_id = '${eng.acl}' AND principal = '${person(BO)}'`,
        );
        publish(db.state, tree(eng.id, openPage, "access"));
        expect(await next(bo, WAIT)).toEqual(access(openPage, null, "edit"));
        expect(await next(bo, WAIT)).toEqual(access(null, eng.id, "edit"));
        expect(data(await next(bo, WAIT))["op"]).toBe("access");
        expect(data(await next(ana, WAIT))["op"]).toBe("access");
        expect(await next(ana, QUIET)).toBeNull(); // ana's level is unchanged

        await db.exec(`DELETE FROM omz.docs_acl_grants WHERE acl_id = '${list}' AND principal = '${person(BO)}'`);
        publish(db.state, tree(eng.id, openPage, "access"));
        expect(data(await next(bo, WAIT))["op"]).toBe("access");
        // The re-check finds a told page it cannot see any more.
        expect(await next(bo, WAIT)).toEqual(access(narrow, null, null));
        publish(db.state, tree(eng.id, openPage, "access"));
        expect(data(await next(bo, WAIT))["op"]).toBe("access");
        expect(await next(bo, QUIET)).toBeNull(); // a loss is told once

        await db.exec(
          `DELETE FROM omz.docs_acl_grants WHERE acl_id = '${eng.acl}' AND principal = '${person(BO)}'`,
        );
        publish(db.state, tree(eng.id, openPage, "moved"));
        expect(await next(bo, WAIT)).toEqual(access(openPage, null, null));
        expect(await next(bo, WAIT)).toEqual(access(null, eng.id, null));
        expect(await next(bo, QUIET)).toBeNull(); // nothing after the loss
        expect(data(await next(ana, WAIT))["op"]).toBe("access");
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
    "streams recheck their credential and end when it no longer holds",
    async () => {
      const db = await TestDb.createAuthed(Config.default(), "", testAuth);
      if (db === null) {
        return;
      }
      const opened: BodyStream[] = [];
      try {
        db.state.extension(RevalidateEvery, () => new RevalidateEvery(EVERY));
        const eng = await db.space("ENG", [
          [person(ANA), 3],
          [person(CHEN), 3],
        ]);
        const ana = await open(db, ANA, `Test ${ANA}`);
        const revoked = await open(db, BO, "Test revoked");
        const switched = await open(db, ANA, `Test ${BO}`);
        const chen = await open(db, CHEN, `Test ${CHEN}`);
        opened.push(ana, revoked, switched, chen);
        expect(await ended(revoked)).toBe(true); // a credential the server now refuses
        expect(await ended(switched)).toBe(true); // a credential of someone else
        await sleep(EVERY * 3);
        await db.exec(`UPDATE omz.people SET active = false WHERE id = '${CHEN}'`);
        expect(await ended(chen)).toBe(true); // an inactive person
        publish(db.state, { type: "space", space_id: eng.id, space_key: "ENG", op: "updated" });
        // a credential that still holds keeps its stream past several checks
        expect(data(await next(ana, WAIT))["op"]).toBe("updated");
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
    "a page moved into a space a stream cannot see is one null to it",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const opened: BodyStream[] = [];
      try {
        const eng = await db.space("ENG", [
          [person(ANA), 4],
          [person(BO), 1],
        ]);
        await db.space("OPS", [[person(ANA), 4]]);
        const ana = await open(db, ANA, "");
        const bo = await open(db, BO, "");
        opened.push(ana, bo);
        const made = await send(db, "POST", "/api/v1/docs/pages", { space_key: "ENG", title: "Plan" });
        const page = made["id"] as string;
        expect(data(await next(bo, WAIT))["op"]).toBe("created");
        expect(data(await next(ana, WAIT))["op"]).toBe("created");
        const toOps = { space_key: "OPS", inherit: true };
        await send(db, "POST", `/api/v1/docs/pages/${page}/move`, toOps);
        expect(await next(bo, WAIT)).toEqual(access(page, null, null));
        // neither move frame names the hidden space or the page
        expect(await next(bo, QUIET)).toBeNull();
        const from = data(await next(ana, WAIT));
        const to = data(await next(ana, WAIT));
        expect([from["op"], from["space_id"]]).toEqual(["moved", eng.id]);
        expect(to["space_key"]).toBe("OPS");
      } finally {
        for (const stream of opened) {
          await stream.drop();
        }
        await db.close();
      }
    },
    TIMEOUT,
  );
});
