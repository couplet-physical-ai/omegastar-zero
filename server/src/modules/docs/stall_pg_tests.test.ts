// Large reads never hold the event loop. A version read, a version diff, a page read and the export of a large tree
// run their whole-document work in core's blocking pool. Another request is answered meanwhile, and the event loop
// is never late by 50 ms. Rust ran this work on its multi-thread runtime. Needs OMZ_TEST_DATABASE_URL.
import { afterAll, describe, expect, test } from "bun:test";

import { F64, jsonParam, jsonText, rawJson, setBlockingInline, shutdownBlocking } from "../../core/index.ts";
import { ANA, RW, type Space, type TestDb, TestDb as Db, person, user } from "./m3/search/fixture.ts";

/** Most the event loop may be late while a large read runs. */
const MAX_LAG = 50; // ms

/** A stored page of about `kib` KiB: headings, long paragraphs with a page link and a float-sized image. */
function pageText(kib: number, linked: string, salt: string): string {
  const content: unknown[] = [];
  let size = 0;
  for (let n = 0; size < kib * 1024; n += 1) {
    const i = String(n).padStart(6, "0");
    const blocks = [
      { type: "heading", attrs: { blockId: `h${i}`, level: 2 }, content: [{ type: "text", text: `Part ${i} ${salt}` }] },
      {
        type: "paragraph",
        attrs: { blockId: `p${i}` },
        content: [
          { type: "text", text: `Body ${i} of the plan, with words to export and compare. `.repeat(8) },
          { type: "pageLink", attrs: { pageId: linked } },
        ],
      },
      { type: "image", attrs: { blockId: `i${i}`, src: "/x.png", width: new F64(50) } },
    ];
    for (const b of blocks) {
      content.push(b);
      size += jsonText(b).length;
    }
  }
  return jsonText({ content, type: "doc" });
}

async function setContent(db: TestDb, page: string, text: string): Promise<void> {
  const pool = db.pool();
  await pool.unsafe("UPDATE omz.docs_pages SET content_json = $2 WHERE id = $1", [page, jsonParam(pool, rawJson(text))]);
}

async function version(db: TestDb, page: string, n: number, text: string): Promise<void> {
  const pool = db.pool();
  await pool.unsafe(
    "INSERT INTO omz.docs_page_versions (page_id, number, kind, title, content_json, state, content_rev, author_id) " +
      "VALUES ($1, $2, 'auto', $3, $4, '\\x00', $2, $5)",
    [page, pool.typed(n, 23), `Plan ${n}`, jsonParam(pool, rawJson(text)), ANA],
  );
}

interface Probe {
  /** The event loop's longest lateness over a 2 ms timer, in ms */
  lag: number;
  /** Small requests answered while the large one ran */
  answered: number;
  /** The large request's status */
  status: number;
  ms: number;
}

/** `GET path` as Ana while a 2 ms timer measures the loop's lateness and a small request runs back to back. */
async function probe(db: TestDb, path: string, small: string): Promise<Probe> {
  let lag = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    lag = Math.max(lag, now - last - 2);
    last = now;
  }, 2);
  const state = { running: true, answered: 0 };
  const others = (async () => {
    while (state.running) {
      const [status] = await db.get(user(ANA, RW), small);
      expect(status).toBe(200);
      if (state.running) state.answered += 1;
    }
  })();
  const t0 = performance.now();
  const response = await db.respond(user(ANA, RW), new Request(`http://localhost${path}`));
  await response.arrayBuffer();
  const ms = performance.now() - t0;
  state.running = false;
  clearInterval(timer);
  await others;
  return { lag, answered: state.answered, status: response.status, ms };
}

async function setup(db: TestDb): Promise<[Space, string, string]> {
  const eng = await db.space("ENG", [[person(ANA), 3]]);
  const target = await db.page(eng, "Target", "");
  const big = await db.page(eng, "Big", "");
  return [eng, target, big];
}

afterAll(async () => {
  setBlockingInline(undefined);
  await shutdownBlocking();
});

describe("stall pg", () => {
  test("large version reads, diffs and page reads leave other requests answered", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [, target, big] = await setup(db);
      const text = pageText(3 * 1024, target, "a");
      await setContent(db, big, text);
      await version(db, big, 1, text);
      await version(db, big, 2, pageText(3 * 1024, target, "b"));
      const small = `/api/v1/docs/pages/${big}/versions?limit=1`;
      const paths = [
        `/api/v1/docs/pages/${big}/versions/1?format=json`,
        `/api/v1/docs/pages/${big}/versions/1?format=markdown`,
        `/api/v1/docs/pages/${big}/versions/1?format=html`,
        `/api/v1/docs/pages/${big}/versions/1?format=text`,
        `/api/v1/docs/pages/${big}/versions/1/diff?against=2`,
        `/api/v1/docs/pages/${big}?format=html&visit=false`,
        `/api/v1/docs/pages/${big}?format=json&visit=false`,
        `/api/v1/docs/pages/${big}/export?format=print`,
      ];
      setBlockingInline(false);
      // A first call starts the pool's workers (each loads the task modules once).
      await probe(db, paths[0] as string, small);
      for (const path of paths) {
        const found = await probe(db, path, small);
        console.log(`pooled ${path.replace(big, "{id}")}: lag ${found.lag.toFixed(1)} ms, ${found.answered} answered, ${found.ms.toFixed(0)} ms`);
        expect(found.status).toBe(200);
        expect(found.answered).toBeGreaterThan(0);
        expect(found.lag).toBeLessThan(MAX_LAG);
      }
      // The same work on the event loop (core's inline mode): what the pool saves.
      setBlockingInline(true);
      const inline = await probe(db, paths[1] as string, small);
      console.log(`inline versions/1?format=markdown: lag ${inline.lag.toFixed(1)} ms, ${inline.answered} answered`);
    } finally {
      setBlockingInline(undefined);
      await db.close();
    }
  }, 120_000);

  test("a large tree exports while other requests are answered", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [eng, target, root] = await setup(db);
      await setContent(db, root, pageText(1024, target, "root"));
      for (let i = 0; i < 20; i += 1) {
        const child = await db.pageIn(eng, eng.acl, root, [`Child ${i}`, ""]);
        await setContent(db, child, pageText(1024, target, `child ${i}`));
      }
      const small = `/api/v1/docs/pages/${root}/versions?limit=1`;
      setBlockingInline(false);
      for (const format of ["zip", "markdown"]) {
        const path = `/api/v1/docs/pages/${root}/export?format=${format}&children=true`;
        const found = await probe(db, path, small);
        console.log(`pooled export ${format} of 21 x 1 MiB pages: lag ${found.lag.toFixed(1)} ms, ${found.answered} answered, ${found.ms.toFixed(0)} ms`);
        expect(found.status).toBe(200);
        expect(found.answered).toBeGreaterThan(0);
        expect(found.lag).toBeLessThan(MAX_LAG);
      }
      setBlockingInline(true);
      const inline = await probe(db, `/api/v1/docs/pages/${root}/export?format=zip`, small);
      console.log(`inline export zip: lag ${inline.lag.toFixed(1)} ms, ${inline.answered} answered, ${inline.ms.toFixed(0)} ms`);
    } finally {
      setBlockingInline(undefined);
      await db.close();
    }
  }, 180_000);
});
