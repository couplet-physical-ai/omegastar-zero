// The v0.1 → v0.2 conversion on a real database, walked end to end.
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import * as Y from "yjs";

import {
  Actor,
  AppState,
  Config,
  Db,
  type Membership,
  MIGRATOR,
  Migrator,
  type ModuleSpec,
  type OmzEnv,
  onError,
  runMigrations,
  settings,
  setupAuthenticator,
  type Sql,
  uuidFromU128,
} from "../../../core/index.ts";
import { type Doc, FRAGMENT, json as jsonv, type Json as DocJson, readY, toText, validate } from "../../../lib/docmodel/index.ts";
import { TempDb } from "../../../core/testing.ts";
import { spec as identitySpec } from "../../identity/index.ts";
import { spec as peopleSpec } from "../../people/index.ts";
import { start } from "../hub.ts";
import { spec } from "../index.ts";
import { DONE, doneData, emptyReport, fromV1, type Report, run, spawn } from "../upgrade.ts";

/** Each test migrates a database and converts it; the second converts 450 pages. */
const TIMEOUT = 300_000; // ms

function u(n: bigint): string {
  return uuidFromU128(n);
}

const ANA = u(0x0193_0000_0000_7000_8000_0000_0000_00a1n);
const BO = u(0x0193_0000_0000_7000_8000_0000_0000_00b2n);
const CHEN = u(0x0193_0000_0000_7000_8000_0000_0000_00c3n);
const DAN = u(0x0193_0000_0000_7000_8000_0000_0000_00d4n);
const BO2 = u(0x0193_0000_0000_7000_8000_0000_0000_00b9n);
const GONE = u(0x0193_0000_0000_7000_8000_0000_0000_00e5n);

const S_ENG = u(0x0193_0000_0000_7000_8000_0000_0000_1001n);
const S_OPS = u(0x0193_0000_0000_7000_8000_0000_0000_1002n);
const S_TWIN = u(0x0193_0000_0000_7000_8000_0000_0000_1003n);

const P_RICH = u(0x0193_0000_0000_7000_8000_0000_0000_2001n);
const P_FIRST = u(0x0193_0000_0000_7000_8000_0000_0000_2002n);
const P_CHILD = u(0x0193_0000_0000_7000_8000_0000_0000_2003n);
const P_BIN = u(0x0193_0000_0000_7000_8000_0000_0000_2004n);
const P_BIN_KID = u(0x0193_0000_0000_7000_8000_0000_0000_2005n);
const P_BROKEN = u(0x0193_0000_0000_7000_8000_0000_0000_2006n);
const P_OPS = u(0x0193_0000_0000_7000_8000_0000_0000_2007n);

const C_ANA = u(0x0193_0000_0000_7000_8000_0000_0000_3001n);
const C_GONE = u(0x0193_0000_0000_7000_8000_0000_0000_3002n);
const A_PNG = u(0x0193_0000_0000_7000_8000_0000_0000_4001n);
const A_TXT = u(0x0193_0000_0000_7000_8000_0000_0000_4002n);
const T_ENG = u(0x0193_0000_0000_7000_8000_0000_0000_5001n);

const PAGE_BASE = 0x0193_0000_0000_7000_8000_0000_0001_0000n;

type Json = unknown;

/** A fresh database (core's [`TempDb`]), as the Rust fixture's `TestDb`. */
class TestDb {
  private constructor(private readonly temp: TempDb) {}

  get url(): string {
    return this.temp.url;
  }

  static async create(): Promise<TestDb | null> {
    const temp = await TempDb.create();
    return temp === null ? null : new TestDb(temp);
  }

  close(): Promise<void> {
    return this.temp.drop();
  }
}

function modules(): ModuleSpec[] {
  return [identitySpec(), peopleSpec(), spec()];
}

async function membership(_state: AppState, _person: string): Promise<Membership> {
  return { email: "", groups: [] };
}

/** A database migrated the way a v0.1.1 install left it, with `seed` written into the v0.1 tables. */
async function v1Database(testDb: TestDb, seedSql: string): Promise<void> {
  const db = await Db.connect(testDb.url);
  try {
    const specs = modules();
    const docs = spec().migrations as Migrator;
    const v1 = new Migrator(docs.migrations.filter((m) => m.version < 8002));
    const first: Migrator[] = [
      MIGRATOR,
      ...specs
        .filter((s) => s.id !== "docs")
        .map((s) => s.migrations)
        .filter((m): m is Migrator => m !== null),
      v1,
    ];
    await runMigrations(db.sql, first);
    await db.sql.unsafe(seedSql);
  } finally {
    await db.close();
  }
}

/** The v0.2 server state over that database: attaching it runs the v0.2 migrations. */
async function upgraded(testDb: TestDb): Promise<[AppState, Sql]> {
  const state = AppState.new(Config.default(), modules(), setupAuthenticator);
  await state.attachDb(await Db.connect(testDb.url));
  state.setMembership(membership);
  return [state, state.db().sql];
}

function peopleSql(): string {
  return (
    "INSERT INTO omz.people (id, email, name, active) VALUES " +
    `('${ANA}', 'ana@example.org', 'Ana Diaz', true), ('${BO}', 'bo@example.org', 'Bo Li', true), ` +
    `('${CHEN}', 'chen@example.org', 'Chen Wu', false), ('${DAN}', 'dan@example.org', 'Dan Ito', true), ` +
    `('${BO2}', 'bo@elsewhere.org', 'Bo Two', true);`
  );
}

/** A v0.1 body of one paragraph. */
function simple(text: string): string {
  return JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
}

function seed(): string {
  const rich = JSON.stringify({
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Release checklist" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Ask " },
          { type: "text", text: "@Bo Li", marks: [{ type: "link", attrs: { href: `person:${BO}` } }] },
          { type: "text", text: " and read " },
          {
            type: "text",
            text: "notes",
            marks: [{ type: "link", attrs: { href: `/api/v1/docs/attachments/${A_TXT}` } }],
          },
          { type: "text", text: " with " },
          { type: "text", text: "care", marks: [{ type: "bold" }, { type: "italic" }] },
          { type: "hardBreak" },
          { type: "text", text: "x = 1", marks: [{ type: "code" }] },
          { type: "text", text: " cc @ana and @ghost, @bo or @bo@example.org." },
        ],
      },
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "tag the build" }] }] }],
      },
      {
        type: "orderedList",
        content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "ship it" }] }] }],
      },
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: true },
            content: [{ type: "paragraph", content: [{ type: "text", text: "tests green" }] }],
          },
        ],
      },
      { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "quoted wisdom" }] }] },
      { type: "codeBlock", attrs: { language: null }, content: [{ type: "text", text: "make release" }] },
      { type: "horizontalRule" },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [{ type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Owner" }] }] }],
          },
          {
            type: "tableRow",
            content: [{ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "platform" }] }] }],
          },
        ],
      },
      {
        type: "image",
        attrs: { src: `/api/v1/docs/attachments/${A_PNG}`, alt: "diagram.png", title: "diagram.png" },
      },
    ],
  });
  const first = simple("first page body");
  const child = simple("child body");
  const bin = simple("trashed body");
  const ops = simple("secret ops plan for @dan and @bo");
  const rev1 = simple("draft one");
  return `${peopleSql()}
        INSERT INTO omz.docs_spaces (id, key, name, description, icon, visibility, created_by, created_at) VALUES
          ('${S_ENG}', 'eng-docs', 'Engineering', 'How we build', '📘', 'everyone', '${ANA}', '2026-01-01T00:00:00Z'),
          ('${S_OPS}', 'ops', 'Operations', '', NULL, 'members', '${BO}', '2026-01-02T00:00:00Z'),
          ('${S_TWIN}', 'engdocs', 'Twin', '', '', 'members', '${GONE}', '2026-01-03T00:00:00Z');
        INSERT INTO omz.docs_space_members (space_id, person_id, level) VALUES
          ('${S_OPS}', '${ANA}', 'read'), ('${S_OPS}', '${GONE}', 'write'), ('${S_OPS}', '${BO}', 'read');
        INSERT INTO omz.docs_space_groups (space_id, group_key, level) VALUES
          ('${S_OPS}', 'Eng-Leads', 'read'), ('${S_OPS}', 'writers', 'write'), ('${S_OPS}', 'bad key', 'write');
        INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, content, plain_text, created_by,
                                    updated_by, updated_at, version, deleted_at) VALUES
          ('${P_RICH}', '${S_ENG}', NULL, 2048, 'Release', '${rich}', 'Release checklist', '${ANA}', '${BO}',
           '2026-02-01T00:00:00Z', 3, NULL),
          ('${P_FIRST}', '${S_ENG}', NULL, 1024, 'First', '${first}', 'first page body', '${ANA}', '${ANA}',
           '2026-02-02T00:00:00Z', 1, NULL),
          ('${P_CHILD}', '${S_ENG}', '${P_RICH}', 1024, 'Child', '${child}', 'child body', '${GONE}', '${GONE}',
           '2026-02-03T00:00:00Z', 1, NULL),
          ('${P_BIN}', '${S_ENG}', '${P_RICH}', 2048, 'Binned', '${bin}', 'trashed body', '${ANA}', '${ANA}',
           '2026-02-04T00:00:00Z', 1, '2026-03-01T00:00:00Z'),
          ('${P_BIN_KID}', '${S_ENG}', '${P_BIN}', 1024, 'Binned kid', '${bin}', 'trashed body', '${ANA}', '${ANA}',
           '2026-02-05T00:00:00Z', 1, '2026-03-01T00:00:00Z'),
          ('${P_BROKEN}', '${S_ENG}', NULL, 4096, 'Broken', '"not a document"', 'legacy words here', '${ANA}',
           '${ANA}', '2026-02-06T00:00:00Z', 1, NULL),
          ('${P_OPS}', '${S_OPS}', NULL, 1024, 'Ops plan', '${ops}', 'secret ops plan', '${BO}', '${BO}',
           '2026-02-07T00:00:00Z', 1, NULL);
        INSERT INTO omz.docs_revisions (page_id, version, title, content, author_id, created_at) VALUES
          ('${P_RICH}', 1, 'Draft', '${rev1}', '${ANA}', '2026-01-10T00:00:00Z'),
          ('${P_RICH}', 2, 'Release', '${rich}', '${GONE}', '2026-01-11T00:00:00Z');
        INSERT INTO omz.docs_comments (id, page_id, anchor_text, body, author_id, resolved, created_at) VALUES
          ('${C_ANA}', '${P_RICH}', 'the build', 'Can you check this, [@Bo Li](person:${BO})?', '${ANA}', true,
           '2026-02-10T00:00:00Z'),
          ('${C_GONE}', '${P_RICH}', NULL, 'old **note** for @Dan', '${GONE}', false, '2026-02-11T00:00:00Z');
        INSERT INTO omz.docs_favorites (page_id, person_id) VALUES ('${P_RICH}', '${ANA}'), ('${P_RICH}', '${GONE}');
        INSERT INTO omz.docs_recent_views (page_id, person_id, viewed_at) VALUES
          ('${P_FIRST}', '${ANA}', '2026-02-20T00:00:00Z');
        INSERT INTO omz.docs_templates (id, space_id, title, description, content, created_by) VALUES
          ('${T_ENG}', '${S_ENG}', 'Runbook', 'Steps', '${first}', '${ANA}');
        INSERT INTO omz.docs_attachments (id, page_id, file_name, content_type, bytes, uploaded_by, created_at) VALUES
          ('${A_PNG}', '${P_RICH}', 'diagram.png', 'image/png', '\\x89504e47', '${ANA}', '2026-01-05T00:00:00Z'),
          ('${A_TXT}', '${P_RICH}', 'notes.txt', 'text/plain', '\\x6e6f746573', '${GONE}', '2026-01-06T00:00:00Z');`;
}

function actor(id: string): Actor {
  return Actor.user({ id, email: "", roles: ["docs:read", "docs:write"] });
}

/** The actor of each request the tests send, as the Rust tests put it in the request extensions. */
const actors = new WeakMap<Request, Actor>();

function router(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.use("*", async (c, next) => {
    const who = actors.get(c.req.raw);
    if (who !== undefined) {
      c.set("actor", who);
    }
    await next();
  });
  app.onError(onError);
  app.route("/", spec().routes(state));
  return app;
}

async function get(app: Hono<OmzEnv>, who: Actor, uri: string): Promise<[number, Json]> {
  const request = new Request(`http://localhost${uri}`);
  actors.set(request, who);
  const response = await app.request(request);
  const text = await response.text();
  let value: Json;
  try {
    value = JSON.parse(text) as Json;
  } catch {
    value = null;
  }
  return [response.status, value];
}

/** `value[a][b]…` as serde_json's `Index`: a missing key, a non-object or an out-of-range index is `null`. */
function at(value: Json, ...path: (string | number)[]): Json {
  let current: Json = value;
  for (const step of path) {
    if (typeof step === "number") {
      current = Array.isArray(current) ? current[step] : undefined;
    } else if (typeof current === "object" && current !== null && !Array.isArray(current)) {
      current = Object.hasOwn(current, step) ? (current as Record<string, Json>)[step] : undefined;
    } else {
      current = undefined;
    }
  }
  return current === undefined ? null : current;
}

async function tuples(db: Sql, query: string, params: unknown[] = []): Promise<unknown[][]> {
  return (await db.unsafe(query, params as never).values()) as unknown as unknown[][];
}

async function scalars<T>(db: Sql, query: string, params: unknown[] = []): Promise<T[]> {
  return (await tuples(db, query, params)).map((row) => row[0] as T);
}

async function scalar<T>(db: Sql, query: string, params: unknown[] = []): Promise<T> {
  const [row] = await tuples(db, query, params);
  if (row === undefined) throw new Error(`no rows: ${query}`);
  return row[0] as T;
}

async function counts(pool: Sql): Promise<number[]> {
  const tables = [
    "docs_spaces",
    "docs_acls",
    "docs_acl_grants",
    "docs_space_aliases",
    "docs_pages",
    "docs_page_state",
    "docs_page_versions",
    "docs_page_version_counters",
    "docs_comments",
    "docs_mentions",
    "docs_files",
    "docs_blobs",
    "docs_page_attachments",
    "docs_templates",
    "docs_stars",
    "docs_visits",
  ];
  const out: number[] = [];
  for (const t of tables) {
    out.push(Number(await scalar(pool, `SELECT count(*) FROM omz.${t}`)));
  }
  return out;
}

async function grants(pool: Sql, space: string): Promise<[string, number][]> {
  return (await tuples(
    pool,
    "SELECT g.principal, g.level FROM omz.docs_acl_grants g JOIN omz.docs_spaces s ON s.acl_id = g.acl_id " +
      "WHERE s.id = $1 ORDER BY g.principal",
    [space],
  )) as [string, number][];
}

/** The document the collaborative editor reads from Yjs state `state`. */
function editorReads(state: Uint8Array): Doc {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment(FRAGMENT);
  Y.applyUpdate(ydoc, state);
  return readY(frag);
}

function bytesOf(v: unknown): number[] {
  return [...new Uint8Array(v as Uint8Array)];
}

describe("upgrade pg", () => {
  test(
    "a v1 install comes up with every page readable and converts once",
    async () => {
      const testDb = await TestDb.create();
      if (testDb === null) return;
      let pool: Sql | null = null;
      try {
        await v1Database(testDb, seed());
        const [state, p] = await upgraded(testDb);
        pool = p;

        const report = await fromV1(state);
        const expected: Report = {
          spaces: 3,
          pages: 7,
          versions: 2,
          comments: 2,
          attachments: 2,
          templates: 1,
          stars: 1,
          visits: 1,
          damaged: [P_BROKEN],
        };
        expect(report).toEqual(expected);
        const afterFirst = await counts(pool);
        expect(await fromV1(state)).toBeNull();
        await pool.unsafe("DELETE FROM omz.settings WHERE key = $1", [DONE]);
        expect(await fromV1(state)).toEqual(emptyReport());
        expect(await counts(pool)).toEqual(afterFirst);

        const spaces = await tuples(
          pool,
          "SELECT id, key, name, description, icon, kind, created_by FROM omz.docs_spaces ORDER BY id",
        );
        expect(spaces).toEqual([
          [S_ENG, "ENGDOCS", "Engineering", "How we build", "📘", "team", ANA],
          [S_OPS, "OPS", "Operations", "", null, "team", BO],
          [S_TWIN, "ENGDOCS2", "Twin", "", null, "team", null],
        ]);
        const aliases = await tuples(pool, "SELECT old_key, space_id FROM omz.docs_space_aliases ORDER BY old_key");
        expect(aliases).toEqual([
          ["eng-docs", S_ENG],
          ["engdocs", S_TWIN],
          ["ops", S_OPS],
        ]);
        expect(await grants(pool, S_ENG)).toEqual([
          ["everyone", 3],
          [`person:${ANA}`, 4],
        ]);
        expect(await grants(pool, S_OPS)).toEqual([
          [`person:${ANA}`, 1],
          [`person:${BO}`, 4],
          ["role:eng-leads", 1],
          ["role:writers", 3],
        ]);
        expect(await grants(pool, S_TWIN)).toEqual([]);

        const tree = await tuples(
          pool,
          "SELECT id, parent_id, position, trash_root, content_rev, created_by, updated_by FROM omz.docs_pages ORDER BY id",
        );
        const row = (id: string) => tree.find((r) => r[0] === id) as unknown[];
        expect(row(P_CHILD)[1]).toBe(P_RICH);
        expect(row(P_BIN_KID)[1]).toBe(P_BIN);
        const pos = (id: string) => row(id)[2] as string;
        expect(pos(P_FIRST) < pos(P_RICH) && pos(P_RICH) < pos(P_BROKEN)).toBe(true);
        expect(pos(P_CHILD) < pos(P_BIN)).toBe(true);
        expect(row(P_BIN)[3]).toBe(P_BIN);
        expect(row(P_BIN_KID)[3]).toBe(P_BIN);
        expect(row(P_RICH)[3]).toBeNull();
        expect([Number(row(P_RICH)[4]), row(P_RICH)[5], row(P_RICH)[6]]).toEqual([3, ANA, BO]);
        expect([row(P_CHILD)[5], row(P_CHILD)[6]]).toEqual([null, null]);
        const [times] = await tuples(
          pool,
          "SELECT created_at::text, edited_at::text, (SELECT created_at::text FROM omz.docs_pages WHERE id = $2) " +
            "FROM omz.docs_pages WHERE id = $1",
          [P_RICH, P_FIRST],
        );
        expect(times).toEqual(["2026-01-10 00:00:00+00", "2026-02-01 00:00:00+00", "2026-02-02 00:00:00+00"]);

        const keys = await scalars<string>(
          pool,
          "SELECT omz.docs_space_key(k) FROM unnest($1::text[]) WITH ORDINALITY AS t(k, n) ORDER BY n",
          [["eng-docs", "ops", "OPS", "engdocs", "nope"]],
        );
        expect(keys).toEqual(["ENGDOCS", "OPS", "OPS", "ENGDOCS2", "nope"]);

        const app = router(state);
        let [status, body] = await get(app, actor(ANA), "/api/v1/docs/spaces/eng-docs");
        expect(status).toBe(200);
        expect(at(body, "key")).toBe("ENGDOCS");
        [status, body] = await get(app, actor(ANA), "/api/v1/docs/spaces/eng-docs/tree");
        expect(status).toBe(200);
        [status] = await get(app, actor(ANA), "/api/v1/docs/spaces/no-such-key");
        expect(status).toBe(404);
        [status, body] = await get(app, actor(ANA), "/api/v1/docs/resolve?url=%2Fapp%2Fdocs%2Feng-docs");
        expect(status).toBe(200);
        expect(at(body, "page", "space_key")).toBe("ENGDOCS");
        await pool.unsafe("UPDATE omz.docs_spaces SET home_page_id = $1 WHERE id = $2", [P_FIRST, S_ENG]);
        [status, body] = await get(app, actor(ANA), "/api/v1/docs/resolve?url=%2Fapp%2Fdocs%2Feng-docs");
        expect(status).toBe(200);
        expect(at(body, "page", "id")).toBe(P_FIRST);
        expect(at(body, "page", "space_key")).toBe("ENGDOCS");
        [status, body] = await get(app, actor(ANA), "/api/v1/docs/resolve?url=%2Fapp%2Fdocs%2Fno-such-key");
        expect(status).toBe(200);
        expect(at(body, "page")).toBeNull();
        [status, body] = await get(app, actor(BO), `/api/v1/docs/pages/${P_RICH}?format=markdown`);
        expect(status).toBe(200);
        const md = at(body, "content") as string;
        for (const part of [
          "# Release checklist",
          `@[Bo Li](person:${BO})`,
          `cc @[Ana Diaz](person:${ANA}) and @ghost, @bo or @[Bo Li](person:${BO}).`,
          `(/api/v1/docs/attachments/${A_TXT}/content)`,
          "**_care_**",
          "`x = 1`",
          "- tag the build",
          "1. ship it",
          "- [x] tests green",
          "> quoted wisdom",
          "make release",
          "platform",
        ]) {
          expect(md).toContain(part);
        }
        [status, body] = await get(app, actor(ANA), `/api/v1/docs/pages/${P_RICH}`);
        expect(status).toBe(200);
        const blocks = at(body, "content", "content") as Json[];
        expect(blocks.every((b) => typeof at(b, "attrs", "blockId") === "string")).toBe(true);
        const image = blocks.find((b) => at(b, "type") === "image");
        const pngFile = await scalar<string>(pool, "SELECT blob_id FROM omz.docs_page_attachments WHERE id = $1", [
          A_PNG,
        ]);
        expect(at(image, "attrs", "attachmentId")).toBe(A_PNG);
        expect(at(image, "attrs", "blobId")).toBe(pngFile);
        expect(at(image, "attrs", "alt")).toBe("diagram.png");

        for (const [who, id, want] of [
          [ANA, P_OPS, 200],
          [BO, P_OPS, 200],
          [DAN, P_OPS, 404],
          [DAN, P_FIRST, 200],
          [DAN, P_CHILD, 200],
          [ANA, P_BIN, 404],
        ] as [string, string, number][]) {
          const [got, answer] = await get(app, actor(who), `/api/v1/docs/pages/${id}?format=text`);
          expect([who, id, got, answer]).toEqual([who, id, want, answer]);
        }
        const [, ops] = await get(app, actor(ANA), `/api/v1/docs/pages/${P_OPS}?format=text`);
        expect(at(ops, "content") as string).toContain("secret ops plan for @dan and @Bo Li");
        [status] = await get(app, actor(CHEN), `/api/v1/docs/pages/${P_FIRST}`);
        expect(status).toBe(403);
        const [, broken] = await get(app, actor(ANA), `/api/v1/docs/pages/${P_BROKEN}?format=text`);
        const text = at(broken, "content") as string;
        expect(text.includes("legacy words here") && text.includes("could not be converted")).toBe(true);

        const bodies = await tuples(
          pool,
          "SELECT p.id, p.content_json, s.seq, s.state FROM omz.docs_pages p " +
            "JOIN omz.docs_page_state s ON s.page_id = p.id",
        );
        expect(bodies.length).toBe(7);
        for (const [id, json, seq, ystate] of bodies) {
          expect(() => validate(json as never)).not.toThrow();
          expect([id, Number(seq)]).toEqual([id, 0]);
          // `Value == Value`: a stored `2.0` only equals a `2.0`.
          expect([id, jsonv.eq(editorReads(new Uint8Array(ystate as Uint8Array)).toJson(), json as DocJson)]).toEqual([
            id,
            true,
          ]);
        }
        const hits = await scalars<string>(
          pool,
          "SELECT id FROM omz.docs_pages WHERE search @@ websearch_to_tsquery('english', $1) ORDER BY id",
          ["quoted wisdom"],
        );
        expect(hits).toEqual([P_RICH]);

        const bytes = await tuples(
          pool,
          "SELECT a.id, a.filename, a.mime, a.size_bytes, b.bytes, a.created_by FROM omz.docs_page_attachments a " +
            "JOIN omz.docs_files f ON f.id = a.blob_id JOIN omz.docs_blobs b ON b.sha256 = f.sha256 " +
            "WHERE a.page_id = $1 ORDER BY a.id",
          [P_RICH],
        );
        expect(bytes.map((r) => [r[0], r[1], r[2], Number(r[3]), bytesOf(r[4]), r[5]])).toEqual([
          [A_PNG, "diagram.png", "image/png", 4, [0x89, 0x50, 0x4e, 0x47], ANA],
          [A_TXT, "notes.txt", "text/plain", 5, [...new TextEncoder().encode("notes")], null],
        ]);

        const versions = await tuples(
          pool,
          "SELECT number, kind, title, content_rev, author_id, contributors, content_json::text, length(state) " +
            "FROM omz.docs_page_versions WHERE page_id = $1 ORDER BY number",
          [P_RICH],
        );
        expect(versions.length).toBe(2);
        const v0 = versions[0] as unknown[];
        const v1 = versions[1] as unknown[];
        expect([v0[0], v0[1], v0[2], Number(v0[3]), v0[4]]).toEqual([1, "auto", "Draft", 1, ANA]);
        expect(v0[5]).toEqual([ANA]);
        expect(v0[6] as string).toContain("draft one");
        expect([v1[0], v1[4], v1[5]]).toEqual([2, null, []]);
        expect(versions.every((v) => Number(v[7]) > 20)).toBe(true);
        const counter = await scalar<number>(
          pool,
          "SELECT counter FROM omz.docs_page_version_counters WHERE page_id = $1",
          [P_RICH],
        );
        expect(counter).toBe(2);
        const stateDoc = await scalar<Uint8Array>(
          pool,
          "SELECT state FROM omz.docs_page_versions WHERE page_id = $1 AND number = 1",
          [P_RICH],
        );
        expect(toText(editorReads(new Uint8Array(stateDoc))).trim()).toBe("draft one");

        const comments = await tuples(
          pool,
          "SELECT id, thread_id, kind, body_text, quote, resolved_at IS NOT NULL, resolved_by, author_id, " +
            "imported_from IS NOT NULL FROM omz.docs_comments ORDER BY id",
        );
        expect(comments.length).toBe(2);
        const [cid, thread, kind, cbody, quote, resolved, by, author, imported] = comments[0] as unknown[];
        expect([cid, thread, kind]).toEqual([C_ANA, C_ANA, "page"]);
        expect((cbody as string).includes("Can you check this") && (cbody as string).includes("Bo Li")).toBe(true);
        expect([quote, resolved, by, author, imported]).toEqual(["the build", true, ANA, ANA, false]);
        const gone = comments[1] as unknown[];
        expect([gone[0], gone[5], gone[6], gone[7], gone[8]]).toEqual([C_GONE, false, null, null, true]);
        expect(gone[3] as string).toContain("old note for @Dan Ito");

        const mentioned = await tuples(
          pool,
          "SELECT comment_id, person_id, mentioned_by FROM omz.docs_mentions WHERE page_id = $1 ORDER BY comment_id NULLS FIRST, person_id",
          [P_RICH],
        );
        expect(mentioned).toEqual([
          [null, ANA, BO],
          [null, BO, BO],
          [C_ANA, BO, ANA],
          [C_GONE, DAN, null],
        ]);
        const opsMentions = await scalar<number>(pool, "SELECT count(*) FROM omz.docs_mentions WHERE page_id = $1", [
          P_OPS,
        ]);
        // bo created the ops space and is in it; dan could not read it
        expect(Number(opsMentions)).toBe(1);

        const stars = await tuples(pool, "SELECT person_id, target_kind, target_id FROM omz.docs_stars");
        expect(stars).toEqual([[ANA, "page", P_RICH]]);
        const visits = await tuples(
          pool,
          "SELECT person_id, page_id, visited_at::text FROM omz.docs_visits WHERE visited_at < $1",
          ["2026-06-01T00:00:00Z"],
        );
        expect(visits).toEqual([[ANA, P_FIRST, "2026-02-20 00:00:00+00"]]);
        const [template] = await tuples(
          pool,
          "SELECT id, space_id, name, description, created_by, content_json::text FROM omz.docs_templates",
        );
        const t = template as unknown[];
        expect([t[0], t[1], t[2], t[3], t[4]]).toEqual([T_ENG, S_ENG, "Runbook", "Steps", ANA]);
        expect((t[5] as string).includes("first page body") && (t[5] as string).includes("blockId")).toBe(true);

        const done = (await settings.get<unknown>(pool, DONE)) as Record<string, Json>;
        expect(at(done, "pages")).toBe(0);
        const audit = await tuples(
          pool,
          "SELECT actor_kind, target, data FROM omz.audit_log WHERE action = 'docs.v1_converted' ORDER BY id",
        );
        expect(audit.length).toBe(2);
        const a0 = audit[0] as unknown[];
        expect([a0[0], a0[1]]).toEqual(["setup", "docs"]);
        expect(at(a0[2], "pages")).toBe(7);
        expect(at(a0[2], "damaged")).toEqual([P_BROKEN]);
        expect(typeof at(a0[2], "at")).toBe("string");
        const v1Left = await scalar<number>(pool, "SELECT count(*) FROM omz.docs_v1_pages");
        expect(Number(v1Left)).toBe(7);
      } finally {
        if (pool !== null) await pool.end({ timeout: 5 });
        await testDb.close();
      }
    },
    TIMEOUT,
  );

  test(
    "a run that stopped part way resumes and batches large spaces",
    async () => {
      const testDb = await TestDb.create();
      if (testDb === null) return;
      let pool: Sql | null = null;
      try {
        const pages: string[] = [];
        for (let n = 0n; n < 450n; n++) {
          const id = u(PAGE_BASE + n);
          const parent = n === 0n ? "NULL" : `'${u(PAGE_BASE + (n - 1n) / 3n)}'`;
          pages.push(
            `('${id}', '${S_ENG}', ${parent}, ${n}, 'Page ${n}', ` +
              `'{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"body ${n}"}]}]}', ` +
              `'body ${n}', '${ANA}', '${ANA}', 1)`,
          );
        }
        const seedSql = `${peopleSql()}
         INSERT INTO omz.docs_spaces (id, key, name, visibility, created_by) VALUES
           ('${S_ENG}', 'eng', 'Engineering', 'everyone', '${ANA}');
         INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, content, plain_text, created_by,
                                     updated_by, version) VALUES ${pages.join(",\n")};`;
        await v1Database(testDb, seedSql);
        const [state, p] = await upgraded(testDb);
        pool = p;
        expect(await run(AppState.new(Config.default(), modules(), setupAuthenticator))).toBe(false);
        const blocker = u(PAGE_BASE + 300n);
        await pool.unsafe(
          "CREATE FUNCTION omz.test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ " +
            `BEGIN IF NEW.id = '${blocker}'::uuid THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`,
        );
        await pool.unsafe(
          "CREATE TRIGGER test_refuse BEFORE INSERT ON omz.docs_pages FOR EACH ROW EXECUTE FUNCTION omz.test_refuse()",
        );
        let failed = false;
        try {
          await fromV1(state);
        } catch {
          failed = true;
        }
        expect(failed).toBe(true);
        const partial = await scalar<number>(pool, "SELECT count(*) FROM omz.docs_pages");
        // the first batch commits, the one holding the refused page does not
        expect(Number(partial)).toBe(200);
        expect(await settings.get<unknown>(pool, DONE)).toBeUndefined();
        await pool.unsafe("DROP TRIGGER test_refuse ON omz.docs_pages");

        spawn(state);
        const docs = start(state);
        let finished: unknown;
        for (let i = 0; i < 600; i++) {
          finished = await settings.get<unknown>(pool, DONE);
          if (finished !== undefined) break;
          await Bun.sleep(50);
        }
        await docs.stop();
        expect(finished).toBeDefined();
        expect(at(finished, "pages")).toBe(250);
        expect(at(finished, "spaces")).toBe(0);
        const rows = await tuples(pool, "SELECT id, parent_id, content_text FROM omz.docs_pages ORDER BY id");
        expect(rows.length).toBe(450);
        rows.forEach(([id, parent, text], i) => {
          const n = BigInt(i);
          expect(id).toBe(u(PAGE_BASE + n));
          expect((text as string).trim()).toBe(`body ${n}`);
          expect(parent).toBe(n > 0n ? u(PAGE_BASE + (n - 1n) / 3n) : null);
        });
        expect(await run(state)).toBe(true);
      } finally {
        if (pool !== null) await pool.end({ timeout: 5 });
        await testDb.close();
      }
    },
    TIMEOUT,
  );
  // TS-only: v0.1 bodies come from jsonb, where a whole-number float (`2.0`) is a core `F64`; every converted copy
  // keeps it a float, as serde_json kept it an f64.
  test(
    "stored whole-number floats are converted as stored",
    async () => {
      const testDb = await TestDb.create();
      if (testDb === null) return;
      let pool: Sql | null = null;
      try {
        const body =
          '{"type":"doc","content":[{"type":"heading","attrs":{"level":2.0},"content":[{"type":"text","text":"Plan"}]},' +
          '{"type":"orderedList","attrs":{"start":3.0},"content":[{"type":"listItem","content":[{"type":"paragraph",' +
          '"content":[{"type":"text","text":"one"}]}]}]}]}';
        const seedSql = `${peopleSql()}
         INSERT INTO omz.docs_spaces (id, key, name, visibility, created_by) VALUES
           ('${S_ENG}', 'eng', 'Engineering', 'everyone', '${ANA}');
         INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, content, plain_text, created_by,
                                     updated_by, version) VALUES
           ('${P_FIRST}', '${S_ENG}', NULL, 1, 'Floats', '${body}', 'Plan one', '${ANA}', '${ANA}', 2);
         INSERT INTO omz.docs_revisions (page_id, version, title, content, author_id, created_at) VALUES
           ('${P_FIRST}', 1, 'Draft', '${body}', '${ANA}', '2026-01-10T00:00:00Z');
         INSERT INTO omz.docs_templates (id, space_id, title, description, content, created_by) VALUES
           ('${T_ENG}', '${S_ENG}', 'Runbook', 'Steps', '${body}', '${ANA}');`;
        await v1Database(testDb, seedSql);
        const [state, p] = await upgraded(testDb);
        pool = p;
        const report = await fromV1(state);
        expect(report).toEqual({ ...emptyReport(), spaces: 1, pages: 1, versions: 1, templates: 1 });
        for (const query of [
          "SELECT content_json::text FROM omz.docs_pages",
          "SELECT content_json::text FROM omz.docs_page_versions",
          "SELECT content_json::text FROM omz.docs_templates",
        ]) {
          const text = await scalar<string>(pool, query);
          expect([query, text.includes('"level": 2.0'), text.includes('"start": 3.0')]).toEqual([query, true, true]);
        }
        // The Yjs state holds the same document (Yjs numbers carry no float/integer split; the reader types them).
        const [ystate, stored] = (await tuples(
          pool,
          "SELECT s.state, p.content_text FROM omz.docs_page_state s JOIN omz.docs_pages p ON p.id = s.page_id",
        ))[0] as [Uint8Array, string];
        expect(toText(editorReads(new Uint8Array(ystate)))).toBe(stored);
        const done = (await settings.get<unknown>(pool, DONE)) as Record<string, Json>;
        expect([at(done, "pages"), at(done, "templates"), typeof at(done, "at")]).toEqual([1, 1, "string"]);
      } finally {
        if (pool !== null) await pool.end({ timeout: 5 });
        await testDb.close();
      }
    },
    TIMEOUT,
  );

  test("the settings value of a finished run is the report with its keys sorted plus at", () => {
    const data = doneData({ ...emptyReport(), pages: 2, damaged: [P_BROKEN] }, "2026-12-19T10:00:00.123456789Z");
    expect(JSON.stringify(data)).toBe(
      `{"at":"2026-12-19T10:00:00.123456789Z","attachments":0,"comments":0,"damaged":["${P_BROKEN}"],` +
        `"pages":2,"spaces":0,"stars":0,"templates":0,"versions":0,"visits":0}`,
    );
  });
});
