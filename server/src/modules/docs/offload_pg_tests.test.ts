// Large pages off the event loop, through the docs routes on PostgreSQL. Every write, read and restore answers alike
// whether the room edits its document itself or in the blocking pool (block ids from one seeded stream). A connected
// peer receives the same content, the stored rows decode to the same document and the room keeps its client id.
// While a large page is written or read, other requests are answered at once.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import * as decoding from "lib0/decoding";
import * as Y from "yjs";

import { jsonText, setBlockingInline, shutdownBlocking } from "../../core/index.ts";
import {
  FRAGMENT,
  fromMarkdown,
  readFull,
  seedNewBlockIds,
  toMarkdownWith,
  validate,
  writeY,
} from "../../lib/docmodel/index.ts";
import * as content from "./content.ts";
import { ServerPeer } from "../../lib/live/peer.ts";
import * as live from "./live.ts";
import { Author } from "./room/index.ts";
import { ANA, BO, CHEN, type Json, RW, type Space, TestDb, person, user } from "./m3/search/fixture.ts";
import { setPieceSizes } from "./db/pieces.ts";
import { corpus } from "./offload_fixture.ts";
import { Depths } from "./room/depth.ts";
import { OFFLOAD_BYTES, applyUpdateLocal } from "./room/index.ts";
import { WIRE_STEP, depthsWire } from "./room/prescan.ts";
import type { DocRoom } from "./room/store.ts";

const SLOW = 900_000; // ms

afterAll(async () => {
  seedNewBlockIds(undefined);
  setBlockingInline(undefined);
  await shutdownBlocking();
});

function jsonRequest(method: string, path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const ana = () => user(ANA, RW);

async function withDb(f: (db: TestDb) => Promise<void>): Promise<void> {
  const db = await TestDb.create();
  if (db === null) {
    return;
  }
  try {
    await f(db);
  } finally {
    live.rooms(db.state).setOffloadBytes(OFFLOAD_BYTES);
    await db.close();
  }
}

async function space(db: TestDb): Promise<Space> {
  return db.space("ENG", [
    [person(ANA), 3],
    [person(BO), 1],
  ]);
}

// The room's page as a read shows it.
function readOf(doc: Y.Doc): string {
  return jsonText(readFull(doc.getXmlFragment(FRAGMENT)).doc.toJson());
}

// The document the page's stored rows hold (snapshot, then updates in seq order).
async function storedDoc(db: TestDb, page: string): Promise<Y.Doc> {
  const doc = new Y.Doc();
  const snap = (await db
    .pool()
    .unsafe("SELECT state FROM omz.docs_page_state WHERE page_id = $1", [page])) as unknown as { state: Uint8Array }[];
  const rows = (await db
    .pool()
    .unsafe(`SELECT "update" FROM omz.docs_page_updates WHERE page_id = $1 ORDER BY seq`, [page])) as unknown as {
    update: Uint8Array;
  }[];
  doc.transact(() => {
    for (const r of snap) applyUpdateLocal(doc, new Uint8Array(r.state));
    for (const r of rows) applyUpdateLocal(doc, new Uint8Array(r.update));
  });
  return doc;
}

// A peer of the room: synced at join, then every broadcast update applied.
class Peer {
  readonly doc = new Y.Doc();
  private readonly rx;

  private constructor(
    private readonly room: DocRoom,
    state: Uint8Array,
  ) {
    this.rx = room.join();
    Y.applyUpdate(this.doc, state);
  }

  leave(): void {
    this.rx.close();
    this.room.leave(PEER_ORIGIN, new Set());
  }

  static async join(room: DocRoom): Promise<Peer> {
    const st = await room.read();
    return new Peer(room, Y.encodeStateAsUpdate(st.doc()));
  }

  drain(): number {
    let n = 0;
    for (;;) {
      const r = this.rx.tryRecv();
      if (!r.ok) return n;
      if (r.value.kind !== "Data") continue;
      const d = decoding.createDecoder(r.value.bytes);
      if (decoding.readVarUint(d) !== 0) continue;
      if (decoding.readVarUint(d) !== 2) continue;
      Y.applyUpdate(this.doc, decoding.readVarUint8Array(d));
      n += 1;
    }
  }
}

type Step = [string, number, string];

const PEER_ORIGIN = 9_001;

// One page through every server write and read, as `mode` makes them.
async function scenario(db: TestDb, page: string, mode: "inline" | "pool", md: string): Promise<Step[]> {
  live.rooms(db.state).setOffloadBytes(mode === "inline" ? Number.POSITIVE_INFINITY : 0);
  seedNewBlockIds(42);
  const out: Step[] = [];
  const room = live.room(db.state, page);
  const client = (await room.read()).doc().clientID;
  const peer = await Peer.join(room);
  let rev: number | null = null;
  const call = async (name: string, req: Request): Promise<Json> => {
    const res = await db.respond(ana(), req);
    const text = await res.text();
    out.push([name, res.status, text]);
    const body = JSON.parse(text) as Json;
    const r: unknown = body?.content_rev;
    if (typeof r === "number" || typeof r === "bigint") rev = Number(r);
    return body;
  };
  const path = `/api/v1/docs/pages/${page}`;
  await call("first write", jsonRequest("PUT", `${path}/content`, { format: "markdown", content: md, base_rev: null }));
  const head = (await db.get(ana(), `${path}?format=json`))[1] as Json;
  const blocks = (head.content.content as Json[]).map((b) => b.attrs.blockId as string);
  const edited = md.replace(/words/g, (w, at: number) => (at % 7 === 0 ? "terms" : w));
  await call("edit", jsonRequest("PUT", `${path}/content`, { format: "markdown", content: edited, base_rev: rev }));
  await call("stale", jsonRequest("PUT", `${path}/content`, { format: "markdown", content: "x", base_rev: 1 }));
  const ops = [
    { op: "append", blocks: [{ type: "paragraph", content: [{ type: "text", text: "appended" }] }] },
    { op: "insert_after", block_id: blocks[0], markdown: "inserted **bold** words" },
    { op: "replace_text", block_id: blocks[1], find: "Lorem", replace: "Ipsum" },
    { op: "set_attrs", block_id: blocks[0], attrs: { level: 3 } },
    { op: "delete", block_id: blocks[2] },
    { op: "replace", block_id: blocks[3], markdown: "replaced\n\n- a\n- b" },
  ];
  await call("ops", jsonRequest("POST", `${path}/ops`, { ops, base_rev: rev }));
  const refused = [{ op: "replace_text", block_id: blocks[1], find: "zzz-not-there", replace: "x" }];
  await call("refused ops", jsonRequest("POST", `${path}/ops`, { ops: refused }));
  const columns = '{"type":"doc","content":[{"type":"columns","content":[{"type":"column","attrs":{"width":50.0},' +
    '"content":[{"type":"paragraph"}]},{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph"}]}]}]}';
  await call("json", jsonRequest("PUT", `${path}/content`, `{"format":"json","content":${columns},"base_rev":${rev}}`));
  await call("html", jsonRequest("PUT", `${path}/content`, { format: "html", content: "<h1>Plan</h1><p>html</p>", overwrite: true }));
  await call("restore", new Request(`http://localhost${path}/versions/2/restore`, { method: "POST" }));
  await call("ops after", jsonRequest("POST", `${path}/ops`, { ops: [{ op: "append", markdown: "last **words**" }] }));
  await room.waitFlushed(30_000);
  const [s, state] = await db.get(ana(), `${path}/state`);
  const fromState = new Y.Doc();
  Y.applyUpdate(fromState, Buffer.from(state.update as string, "base64"));
  const st = await room.read();
  peer.drain();
  const roomRead = readOf(st.doc());
  out.push(["state route", s, readOf(fromState) === roomRead ? "same" : readOf(fromState)]);
  out.push(["peer", 0, readOf(peer.doc) === roomRead ? "same" : readOf(peer.doc)]);
  out.push(["stored rows", 0, readOf(await storedDoc(db, page)) === roomRead ? "same" : "differs"]);
  out.push(["client id", 0, st.doc().clientID === client ? "kept" : "changed"]);
  out.push(["page", 0, jsonText(((await db.get(ana(), `${path}?format=json`))[1] as Json).content)]);
  out.push(["room", 0, roomRead]);
  peer.leave();
  return out;
}

/** The smallest markdown size the tests call large: its page's depth index needs two commit pieces. */
const LARGE = 400 * 1024;

/** How many depth runs the room's index holds for `md` written into a blank page. */
function depthRuns(md: string): number {
  const d = new Y.Doc();
  d.transact(() => writeY(d.getXmlFragment(FRAGMENT), fromMarkdown(md)));
  const index = Depths.withSpans();
  expect(index.record(Y.encodeStateAsUpdate(d))).toBeNull();
  const heads = depthsWire(index).heads;
  let runs = 0;
  for (let c = 3; c < heads.length; c += 4) runs += heads[c] as number;
  return runs;
}

test(
  "a large page's writes answer the same in the blocking pool as in the room's transaction",
  () =>
    withDb(async (db) => {
      setBlockingInline(true);
      const eng = await space(db);
      // A few blocks run in the room's transaction.
      // The larger page goes to the pool, and its updates come back in steps.
      // Its depth index has more runs than one commit piece holds, so the room commits it over several turns.
      expect(depthRuns(corpus(LARGE))).toBeGreaterThan(WIRE_STEP);
      for (const bytes of [300, LARGE]) {
        const md = corpus(bytes);
        const a = await db.page(eng, `Inline ${bytes}`, "");
        const b = await db.page(eng, `Pool ${bytes}`, "");
        const c = await db.page(eng, `Pieces ${bytes}`, "");
        const inline = await scenario(db, a, "inline", md);
        const pool = await scenario(db, b, "pool", md);
        // Every value past 4 Ki units goes to the database in pieces of 64 Ki.
        // A snapshot reads its rows in pieces of 64 KiB (`db/pieces.ts`).
        setPieceSizes({ stage: 4096, piece: 64 * 1024, bytes: 64 * 1024 });
        let pieces: Step[];
        try {
          pieces = await scenario(db, c, "pool", md);
        } finally {
          setPieceSizes(undefined);
        }
        for (const [name, status, text] of inline) {
          if (name === "state route" || name === "peer" || name === "stored rows" || name === "client id") {
            expect(text, `${bytes}: ${name}`).toMatch(/^(same|kept)$/);
          }
          expect(status, `${bytes}: ${name}`).toBeLessThan(500);
        }
        for (const [mode, steps] of [["pool", pool], ["pieces", pieces]] as const) {
          expect(steps.map((s) => s.slice(0, 2)), `${bytes} ${mode}: statuses`).toEqual(inline.map((s) => s.slice(0, 2)));
          for (let i = 0; i < inline.length; i++) {
            expect(steps[i]?.[2], `${bytes} ${mode}: ${inline[i]?.[0]}`).toBe(inline[i]?.[2] as string);
          }
        }
      }
    }),
  SLOW,
);

test(
  "with the real pool the room's client id, peers and stored rows stay in step",
  () =>
    withDb(async (db) => {
      setBlockingInline(false);
      seedNewBlockIds(undefined);
      const eng = await space(db);
      const page = await db.page(eng, "Pool", "");
      const steps = await scenario(db, page, "pool", corpus(300 * 1024));
      for (const [name, status, text] of steps) {
        expect(status, name).toBeLessThan(500);
        if (name === "state route" || name === "peer" || name === "stored rows") expect(text, name).toBe("same");
        if (name === "client id") expect(text).toBe("kept");
      }
      // The room loads again from its rows (their depth check in the pool), reads the same and takes writes.
      const room = live.room(db.state, page);
      await room.waitFlushed(30_000);
      const before = readOf((await room.read()).doc());
      expect(live.rooms(db.state).evictNow(page)).toBe(true);
      const again = live.room(db.state, page);
      expect(again).not.toBe(room);
      expect(readOf((await again.read()).doc())).toBe(before);
      const [status] = await db.call(
        ana(),
        jsonRequest("POST", `/api/v1/docs/pages/${page}/ops`, { ops: [{ op: "append", markdown: "after the load" }] }),
      );
      expect(status).toBe(200);
      expect(readOf((await again.read()).doc())).toContain("after the load");
      // A page with no Yjs rows yet is seeded from its content in the pool.
      const fresh = await db.page(eng, "Seeded", "");
      const json = jsonText(readFull((await again.read()).doc().getXmlFragment(FRAGMENT)).doc.toJson());
      await db.exec(`UPDATE omz.docs_pages SET content_json = '${json.replaceAll("'", "''")}'::jsonb WHERE id = '${fresh}'`);
      const seeded = live.room(db.state, fresh);
      const seededRead = readOf((await seeded.read()).doc());
      expect(seededRead).toContain("after the load");
    }),
  SLOW,
);

test(
  "a version's Yjs state is merged from the stored rows in the pool, and unreadable rows are refused as before",
  () =>
    withDb(async (db) => {
      setBlockingInline(false);
      const eng = await space(db);
      for (const bytes of [300, 300 * 1024]) {
        const page = await db.page(eng, `Versions ${bytes}`, "");
        const path = `/api/v1/docs/pages/${page}`;
        const [put] = await db.call(
          ana(),
          jsonRequest("PUT", `${path}/content`, { format: "markdown", content: corpus(bytes), base_rev: null }),
        );
        expect(put).toBe(200);
        await live.room(db.state, page).waitFlushed(30_000);
        const [status, version] = await db.call(ana(), jsonRequest("POST", `${path}/versions`, { label: "Kept" }));
        expect(status).toBe(201);
        const stored = (await db
          .pool()
          .unsafe("SELECT state FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2", [
            page,
            (version as Json).number,
          ])) as unknown as { state: Uint8Array }[];
        const kept = new Y.Doc();
        Y.applyUpdate(kept, new Uint8Array(stored[0]?.state as Uint8Array));
        expect(readOf(kept)).toBe(readOf((await live.room(db.state, page).read()).doc()));
        // A row Yjs cannot decode: 409 docs_state_unreadable with the decoder's message, whatever the size.
        await db
          .pool()
          .unsafe(`INSERT INTO omz.docs_page_updates (page_id, "update") VALUES ($1, $2)`, [
            page,
            Buffer.from([0xff, 0xff, 0xff]),
          ]);
        const [refused, body] = await db.call(ana(), jsonRequest("POST", `${path}/versions`, { label: "Refused" }));
        expect([refused, (body as Json).error.code]).toEqual([409, "docs_state_unreadable"]);
        expect((body as Json).error.message).toStartWith("the page's stored Yjs state cannot be read: ");
        expect((body as Json).error.message.length).toBeGreaterThan("the page's stored Yjs state cannot be read: ".length);
      }
    }),
  SLOW,
);

// The notices of `page` (its id written as PAGE), in a stable order.
async function notices(db: TestDb, page: string): Promise<string[]> {
  const rows = (await db
    .pool()
    .unsafe(
      "SELECT person_id, kind, data::text AS data FROM omz.notify_inbox WHERE data ->> 'page_id' = $1 " +
        "ORDER BY kind, person_id, data::text",
      [page],
    )) as unknown as { person_id: string; kind: string; data: string }[];
  return rows.map((r) => `${r.person_id} ${r.kind} ${r.data.replaceAll(page, "PAGE")}`);
}

async function settledNotices(db: TestDb, page: string, want: number): Promise<string[]> {
  const until = Date.now() + 20_000;
  for (;;) {
    const got = await notices(db, page);
    if (got.length >= want || Date.now() > until) return got;
    await Bun.sleep(50);
  }
}

test(
  "the notices after a derive in the pool are those of a derive on the event loop",
  () =>
    withDb(async (db) => {
      setBlockingInline(false);
      seedNewBlockIds(undefined);
      const eng = await space(db);
      const body = `${corpus(300 * 1024)}\n\nask @[Bo](person:${BO}) and @[Chen](person:${CHEN})\n`;
      const out: string[][] = [];
      for (const offload of [Number.POSITIVE_INFINITY, 0]) {
        live.rooms(db.state).setOffloadBytes(offload);
        const page = await db.page(eng, "Plan", "");
        await db
          .pool()
          .unsafe("INSERT INTO omz.docs_watchers (person_id, target_kind, target_id) VALUES ($1, 'page', $2)", [
            BO,
            page,
          ]);
        const [status, first] = await db.call(
          ana(),
          jsonRequest("PUT", `/api/v1/docs/pages/${page}/content`, { format: "markdown", content: body, base_rev: null }),
        );
        expect(status).toBe(200);
        const again = `${body}\nmore words @[Bo](person:${BO})\n`;
        const [status2] = await db.call(
          ana(),
          jsonRequest("PUT", `/api/v1/docs/pages/${page}/content`, {
            format: "markdown",
            content: again,
            base_rev: (first as Json).content_rev,
          }),
        );
        expect(status2).toBe(200);
        out.push(await settledNotices(db, page, 2));
      }
      // Bo is told of the mention once and of the edits as a watcher; Chen (no access) never.
      expect(out[0]?.filter((n) => n.includes("docs.mention")).length, out[0]?.join("\n")).toBe(1);
      expect(out[0]?.some((n) => n.includes("docs.watch")), out[0]?.join("\n")).toBe(true);
      expect(out[0]?.some((n) => n.startsWith(CHEN)), out[0]?.join("\n")).toBe(false);
      expect(out[1]).toEqual(out[0] as string[]);
    }),
  SLOW,
);

// Linux's scheduler counters for this process's main thread, the one running JavaScript.
const SCHEDSTAT = `/proc/self/task/${process.pid}/schedstat`;
const HAS_SCHEDSTAT = existsSync(SCHEDSTAT);

// The CPU time the main thread has run so far (ms). Without the counters (not Linux) it is the wall time.
function threadCpu(): number {
  if (!HAS_SCHEDSTAT) {
    return performance.now();
  }
  return Number(readFileSync(SCHEDSTAT, "utf8").split(" ")[0]) / 1e6;
}

// Keeps the main thread busy for `ms` of its own CPU time, as a synchronous step of that length would.
function busyFor(ms: number): void {
  const until = threadCpu() + ms;
  while (threadCpu() < until) {
    // Spins.
  }
}

// The longest the event loop was kept busy while `work` ran, and how many small requests were answered meanwhile.
// A 1 ms interval's gap past its period counts only up to the main thread's CPU time in it.
// Under load, neighbouring processes kept this thread waiting for a CPU for 115 ms of a 121 ms gap.
// That wait is not the work's.
async function lagDuring(db: TestDb, small: string, work: () => Promise<unknown>): Promise<[number, number]> {
  let last = performance.now();
  let ran = threadCpu();
  let worst = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    const cpu = threadCpu();
    worst = Math.max(worst, Math.min(now - last - 1, cpu - ran));
    last = now;
    ran = cpu;
  }, 1);
  const state = { done: false };
  let answered = 0;
  const others = (async () => {
    while (!state.done) {
      const [status] = await db.get(user(BO, RW), `/api/v1/docs/pages/${small}?format=none`);
      if (status === 200) {
        answered += 1;
      }
      await Bun.sleep(5);
    }
  })();
  try {
    await work();
    // A stall at the very end shows at the probe's next tick.
    await Bun.sleep(5);
  } finally {
    state.done = true;
    await others;
    clearInterval(probe);
  }
  return [worst, answered];
}

/** Most the event loop may be late while a large page is written or read (ms). */
const MAX_LAG = 50;

/**
 * Runs `work` (made by `attempt`) once while another request is answered back to back. The longest event-loop stall
 * must stay under [`MAX_LAG`], and the other request must be answered meanwhile.
 *
 * The garbage of the setup is collected first. Building a 4 MiB page allocates hundreds of MB.
 * A full collection of it paused this process for 90 to 270 ms (`BUN_JSC_logGC=1`, docs group on a c7i).
 * Landing in `work`, such a pause would be measured as the work's own.
 */
async function bounded(db: TestDb, small: string, name: string, attempt: () => Promise<() => Promise<unknown>>): Promise<void> {
  const work = await attempt();
  Bun.gc(true);
  const [lag, answered] = await lagDuring(db, small, work);
  console.log(`${name}: longest stall ${lag.toFixed(0)} ms, ${answered} other requests answered`);
  expect(lag, `${name}: longest event-loop stall (ms)`).toBeLessThan(MAX_LAG);
  expect(answered, `${name}: other requests answered meanwhile`).toBeGreaterThan(0);
}

test(
  "a 120 ms synchronous step on the event loop is measured as a stall",
  () =>
    withDb(async (db) => {
      const eng = await space(db);
      const small = await db.page(eng, "Small", "");
      const [lag] = await lagDuring(db, small, async () => {
        await Bun.sleep(5);
        busyFor(120);
      });
      console.log(`a 120 ms synchronous step: longest stall ${lag.toFixed(0)} ms`);
      expect(lag).toBeGreaterThanOrEqual(MAX_LAG);
    }),
  SLOW,
);

test(
  "while a large page is written or read, other requests are answered at once",
  () =>
    withDb(async (db) => {
      setBlockingInline(false);
      seedNewBlockIds(undefined);
      live.rooms(db.state).setOffloadBytes(OFFLOAD_BYTES);
      const eng = await space(db);
      const small = await db.page(eng, "Small", "");
      const big = await db.page(eng, "Big", "");
      const path = `/api/v1/docs/pages/${big}`;
      // 1 MiB of markdown: 16.5k blocks, 6.9 MiB of content JSON (past the 4 MiB a new page may hold).
      const md = corpus(1 << 20);
      await db.respond(ana(), jsonRequest("PUT", `${path}/content`, { format: "markdown", content: md, base_rev: null }));
      await db.get(user(BO, RW), `/api/v1/docs/pages/${small}?format=none`);
      // A whole-page edit keeps the block ids, so it writes a few blocks. It snapshots version 1.
      const [, read] = await db.get(ana(), `${path}?format=json`);
      const ids = toMarkdownWith(validate((read as Json).content), { blockIds: true, pageTitle: undefined });
      const rev = (): Promise<number> =>
        db.get(ana(), `${path}?format=none`).then(([, b]) => (b as Json).content_rev as number);
      // Each answer must be the write or read itself, not a refusal.
      const answered = async (req: Request): Promise<void> => {
        const res = await db.respond(ana(), req);
        const text = await res.text();
        expect([res.status, text.slice(0, 200)]).toEqual([200, expect.any(String)]);
      };
      const cases: [string, () => Promise<unknown>][] = [
        ["GET state", () => answered(new Request(`http://localhost${path}/state`))],
        [
          "ops (settle, edit in the pool, derive)",
          async () =>
            answered(
              jsonRequest("POST", `${path}/ops`, { ops: [{ op: "append", markdown: "more words" }], base_rev: await rev() }),
            ),
        ],
        [
          "PUT content (settle, convert, write in the pool, derive)",
          async () =>
            answered(
              jsonRequest("PUT", `${path}/content`, { format: "markdown", content: withTerms(ids, 41), base_rev: await rev() }),
            ),
        ],
        ["restore", () => answered(new Request(`http://localhost${path}/versions/1/restore`, { method: "POST" }))],
      ];
      for (const [name, work] of cases) {
        await bounded(db, small, name, async () => work);
      }
    }),
  SLOW,
);

// One operation family per test on a page of 4 MiB of markdown (about 14 MiB of Yjs state), as `bounded` measures
// it. The request body of a whole-page write is read by core before docs starts. The write path is measured
// from there (`content.putContent`), so the body read is not part of it.

const FOUR_MIB = 4 << 20;

interface Big {
  eng: Space;
  small: string;
  page: string;
  md: string;
  /** The page as markdown with its block ids, which a whole-page edit keeps */
  ids: string;
}

// A space with a small page and a page holding 4 MiB of markdown, with the room's work in the blocking pool.
async function bigPage(db: TestDb): Promise<Big> {
  setBlockingInline(false);
  seedNewBlockIds(undefined);
  live.rooms(db.state).setOffloadBytes(OFFLOAD_BYTES);
  const eng = await space(db);
  const small = await db.page(eng, "Small", "");
  const page = await db.page(eng, "Big", "");
  const md = corpus(FOUR_MIB);
  await putMarkdown(db, page, md, null);
  await db.get(user(BO, RW), `/api/v1/docs/pages/${small}?format=none`);
  const [, read] = await db.get(ana(), `/api/v1/docs/pages/${page}?format=json`);
  const ids = toMarkdownWith(validate((read as Json).content), { blockIds: true, pageTitle: undefined });
  return { eng, small, page, md, ids };
}

// `md` with every `n`th "words" changed: an edit of a few blocks.
function withTerms(md: string, n: number): string {
  return md.replace(/words/g, (w, at: number) => (at % n === 0 ? "terms" : w));
}

// A whole-page write of `md` as Ana, from after the body read; `base` null overwrites.
async function putMarkdown(db: TestDb, page: string, md: string, base: bigint | null): Promise<unknown> {
  const body: content.ContentIn = {
    format: "markdown",
    content: md,
    base_rev: base,
    overwrite: base === null,
    version_label: null,
  };
  return content.putContent(db.state, await db.caller(ANA, RW), page, body);
}

// Drops the page's room once its writes are stored, so the next use loads it from the stored rows.
async function evicted(db: TestDb, page: string): Promise<void> {
  await live.room(db.state, page).waitFlushed(60_000);
  for (let i = 0; i < 200 && !live.rooms(db.state).evictNow(page); i++) {
    await Bun.sleep(50);
  }
}

test(
  "a 4 MiB page's whole-page writes leave the event loop free",
  () =>
    withDb(async (db) => {
      const big = await bigPage(db);
      await bounded(db, big.small, "first write of a blank page", async () => {
        const blank = await db.page(big.eng, "Blank", "");
        await live.room(db.state, blank).read();
        return () => putMarkdown(db, blank, big.md, null);
      });
      let edit = 0;
      await bounded(db, big.small, "overwrite with an edit", async () => {
        edit += 1;
        const next = withTerms(big.ids, 40 + edit);
        return () => putMarkdown(db, big.page, next, null);
      });
    }),
  SLOW,
);

test(
  "a 4 MiB page's block ops leave the event loop free",
  () =>
    withDb(async (db) => {
      const big = await bigPage(db);
      const path = `/api/v1/docs/pages/${big.page}`;
      await bounded(db, big.small, "append with base_rev", async () => {
        await live.room(db.state, big.page).waitFlushed(60_000);
        const [, head] = await db.get(ana(), `${path}?format=none`);
        const ops = { ops: [{ op: "append", markdown: "more **words**" }], base_rev: (head as Json).content_rev };
        return () => db.respond(ana(), jsonRequest("POST", `${path}/ops`, ops));
      });
    }),
  SLOW,
);

test(
  "a 4 MiB page's state read leaves the event loop free",
  () =>
    withDb(async (db) => {
      const big = await bigPage(db);
      const path = `/api/v1/docs/pages/${big.page}/state`;
      await bounded(db, big.small, "GET state", async () => async () => {
        const res = await db.respond(ana(), new Request(`http://localhost${path}`));
        expect(res.status).toBe(200);
        return res.arrayBuffer();
      });
    }),
  SLOW,
);

test(
  "a 4 MiB page's restore leaves the event loop free",
  () =>
    withDb(async (db) => {
      const big = await bigPage(db);
      const path = `/api/v1/docs/pages/${big.page}`;
      // A write onto a blank page takes no snapshot: the edit below makes version 1, the 4 MiB page. Each run edits
      // the page again, then restores version 1 over the edit.
      let edit = 0;
      await bounded(db, big.small, "restore of the 4 MiB version over an edit", async () => {
        edit += 1;
        await putMarkdown(db, big.page, withTerms(big.ids, 40 + edit), null);
        return async () => {
          const res = await db.respond(ana(), new Request(`http://localhost${path}/versions/1/restore`, { method: "POST" }));
          expect(res.status).toBe(200);
          return res.text();
        };
      });
    }),
  SLOW,
);

test(
  "a 4 MiB page's room loads leave the event loop free",
  () =>
    withDb(async (db) => {
      const big = await bigPage(db);
      await bounded(db, big.small, "room load from the stored rows", async () => {
        await evicted(db, big.page);
        return () => live.room(db.state, big.page).read();
      });
      // A socket joining with no copy of the page (a new browser, a phone's first visit) gets the whole document.
      await bounded(db, big.small, "SyncStep2 for a peer with no copy", async () => {
        const room = live.room(db.state, big.page);
        await room.read();
        return () => room.syncStep2(new Map());
      });
      // A server copy (as Drive's file rooms keep one) takes the whole document when it joins.
      await bounded(db, big.small, "a server copy joining the room", async () => {
        const room = live.room(db.state, big.page);
        await room.read();
        return async () => {
          const copy = await ServerPeer.join(room, { author: Author.default() });
          await copy.leave();
        };
      });
      await bounded(db, big.small, "room load seeding a page from its content_json", async () => {
        const seeded = await db.page(big.eng, "Seeded", "");
        await db
          .pool()
          .unsafe(
            "UPDATE omz.docs_pages SET content_json = (SELECT content_json FROM omz.docs_pages WHERE id = $1) WHERE id = $2",
            [big.page, seeded],
          );
        return () => live.room(db.state, seeded).read();
      });
    }),
  SLOW,
);
