import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { Hono } from "hono";
import { PptxHandler, PresentationBuilder } from "ooxml-core/pptx";
import { writeSlidesToYDoc } from "ooxml-core/pptx/editor/render/collaboration-sync";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";

import { blockingCause } from "../../../core/blocking.ts";
import { Actor, type AppState, type Authenticator, type OmzEnv, websocket } from "../../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../../core/testing.ts";
import { spec as notifySpec } from "../../notify/index.ts";
import { spec as peopleSpec } from "../../people/index.ts";
import { setConnector } from "../context.ts";
import { FakeEngine } from "../fake-engine.ts";
import { spec } from "../index.ts";
import m18001 from "../migrations/18001_drive_live.sql" with { type: "text" };
import { csvWorkbook } from "./csv.ts";
import { baseOf, exportFile } from "./export.ts";
import { PDF_ANNOTATIONS, pdfAnnotations } from "./pdf.ts";
import { DriveStore } from "./store.ts";
import { OMZ_MAP, SERVER_CLIENT, SERVER_ORIGIN, timing } from "./file.ts";
import { MAX_SOCKETS_PER_PERSON_FILE, RESEEDED, fileGone, fileRoom, live, recheck, rooms, routes, snapshotLock, stop } from "./index.ts";

const ADA = "01a2911e-3000-7000-8000-00000000000a";
const BO = "01a2911e-3000-7000-8000-00000000000b";
const CLEO = "01a2911e-3000-7000-8000-00000000000c";
const DEE = "01a2911e-3000-7000-8000-00000000000d";
const MEMBER = ["drive:read", "drive:write", "notify:read"];
const PEOPLE: Record<string, { name: string; roles: string[] }> = {
  [ADA]: { name: "Ada Example", roles: MEMBER },
  [BO]: { name: "Bo Example", roles: MEMBER },
  [CLEO]: { name: "Cleo Example", roles: MEMBER },
  [DEE]: { name: "Dee Example", roles: MEMBER },
};

// `Authorization: Bearer <person id>` is that person.
const byBearer: Authenticator = (_state, headers) => {
  const who = (headers.get("authorization") ?? "").replace(/^Bearer /u, "");
  const person = PEOPLE[who];
  if (person === undefined) return Promise.resolve(Actor.anonymous());
  return Promise.resolve(Actor.user({ id: who, email: `${person.name.split(" ")[0]?.toLowerCase()}@example.com`, roles: person.roles }));
};

const skip = process.env["OMZ_TEST_DATABASE_URL"] === undefined;

// The editors' libraries load with this file, here and in a blocking-pool worker, never inside a test.
// A cold load takes seconds on a busy host.
if (!skip) {
  const [folio, made] = await Promise.all([
    import("@stll/folio-core/server"),
    import("@stll/folio-core/utils/createDocument"),
    import("@stll/folio-core/controller/canonicalYjsRoom"),
    import("@stll/docx-core/ops"),
    import("ooxml-core/xlsx/load"),
    import("ooxml-core/xlsx/collab"),
  ]);
  await baseOf("docx", new Uint8Array(await folio.createDocx(made.createDocumentWithText("warm"))), "warm.docx");
  await baseOf("csv", new TextEncoder().encode("a\n1\n"), "warm.csv");
  // An empty slide room is refused once its libraries loaded.
  await exportFile("pptx", new Uint8Array(), Y.encodeStateAsUpdate(new Y.Doc()), "warm.pptx").catch(() => {});
  await exportFile("pdf", makePdf(1, null), Y.encodeStateAsUpdate(new Y.Doc()), "warm.pdf");
}
let temp: TempDb | null = null;
let state: AppState;
let engine: FakeEngine;
let app: Hono<OmzEnv>;
let server: ReturnType<typeof Bun.serve> | null = null;
let base = "";

async function ask(as: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; res: Response }> {
  const init: RequestInit & { headers: Record<string, string> } = { method, headers: { authorization: `Bearer ${as}`, ...headers } };
  if (body instanceof FormData || body instanceof Uint8Array) init.body = body as RequestInit["body"];
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await app.request(`/api/v1/drive${path}`, init);
  const text = await res.clone().text();
  let json: any = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, res };
}

const enc = encodeURIComponent;

async function upload(as: string, name: string, bytes: Uint8Array | string): Promise<any> {
  const form = new FormData();
  form.append("file", new Blob([typeof bytes === "string" ? bytes : Buffer.from(bytes)]));
  form.append("name", name);
  const up = await ask(as, "POST", "/files", form);
  expect(up.status).toBe(201);
  return up.json;
}

async function share(item: string, person: string, role: "viewer" | "editor"): Promise<string> {
  const out = await ask(ADA, "POST", `/items/${enc(item)}/shares`, { person_id: person, role });
  expect(out.status).toBe(201);
  return out.json.id as string;
}

async function until(f: () => boolean, ms = 10_000): Promise<void> {
  const end = performance.now() + ms;
  while (!f()) {
    if (performance.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

/** A small PDF of `pages` pages, the first with a note (an unnamed /Text annotation) when `note` is set. */
function makePdf(pages: number, note: string | null): Uint8Array {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(" ")}] /Count ${pages} >>`];
  for (let i = 0; i < pages; i += 1) {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${i === 0 && note !== null ? ` /Annots [${3 + pages} 0 R]` : ""} >>`);
  }
  if (note !== null) objs.push(`<< /Type /Annot /Subtype /Text /Rect [100 700 124 724] /Contents (${note}) /C [1 0.8 0.2] >>`);
  let out = "%PDF-1.7\n";
  const at: number[] = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

function uuidOf(bytes: Uint8Array): string {
  const h = Buffer.from(bytes).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A y-websocket client as the libraries' providers speak it, with Docs' `?ack=1` extras understood. */
class Client {
  readonly doc = new Y.Doc();
  readonly awareness = new Awareness(this.doc);
  readonly ws: WebSocket;
  epoch: string | null = null;
  opened = false;
  synced = false;
  closed: number | null = null;
  /** The last stored count the server sent (`?ack=1`), and what it was when the socket closed. */
  count: number | null = null;
  countAtClose: number | null = null;
  /** Resolves with the close code once the socket closed. */
  readonly gone = Promise.withResolvers<number>();

  constructor(
    item: string,
    readonly person: string,
  ) {
    this.ws = new WebSocket(`${base}/api/v1/drive/items/${enc(item)}/live?ack=1`, { headers: { authorization: `Bearer ${person}` } } as unknown as string[]);
    this.ws.binaryType = "arraybuffer";
    this.awareness.setLocalStateField("user", { id: person, name: PEOPLE[person]?.name, color: "#336699" });
    this.ws.addEventListener("open", () => {
      this.opened = true;
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, 0);
      writeSyncStep1(e, this.doc);
      this.send(encoding.toUint8Array(e));
      this.sendAwareness([this.doc.clientID]);
    });
    this.ws.addEventListener("message", (m) => this.received(new Uint8Array(m.data as ArrayBuffer)));
    this.ws.addEventListener("close", (e) => {
      this.countAtClose = this.count;
      this.closed = e.code;
      this.gone.resolve(e.code);
    });
    this.doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin === this) return;
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, 0);
      writeUpdate(e, u);
      this.send(encoding.toUint8Array(e));
    });
    this.awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin === "local") this.sendAwareness([...added, ...updated, ...removed]);
    });
  }

  private send(bytes: Uint8Array): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(bytes);
  }

  private sendAwareness(clients: number[]): void {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint8Array(e, encodeAwarenessUpdate(this.awareness, clients));
    this.send(encoding.toUint8Array(e));
  }

  private received(bytes: Uint8Array): void {
    const d = decoding.createDecoder(bytes);
    while (decoding.hasContent(d)) {
      const type = decoding.readVarUint(d);
      if (type === 101) {
        this.epoch = uuidOf(decoding.readUint8Array(d, 16));
      } else if (type === 0) {
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, 0);
        const step = readSyncMessage(d, e, this.doc, this);
        if (step === 1) this.synced = true;
        if (encoding.length(e) > 1) this.send(encoding.toUint8Array(e));
      } else if (type === 1) {
        applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(d), this);
      } else if (type === 102) {
        this.count = decoding.readVarUint(decoding.createDecoder(decoding.readVarUint8Array(d)));
      } else if (type >= 100) {
        decoding.readVarUint8Array(d);
      } else {
        return;
      }
    }
  }

  omz(): Y.Map<unknown> {
    return this.doc.getMap(OMZ_MAP);
  }

  async ready(): Promise<this> {
    await until(() => this.synced || this.closed !== null);
    if (this.closed !== null) throw new Error(`closed ${this.closed}`);
    await until(() => this.omz().get("epoch") !== undefined);
    return this;
  }

  close(): void {
    this.awareness.destroy();
    this.ws.close();
  }
}

function fileRoomOf(item: string) {
  return fileRoom(state, item);
}

/** The graces of rooms nobody is in, run by the test instead of a timer. */
class HeldGraces {
  private readonly ends: (() => Promise<void>)[] = [];
  private changed = Promise.withResolvers<void>();
  private readonly was = live(state).later;

  constructor() {
    live(state).later = (_ms, f) => {
      let on = true;
      this.ends.push(async () => {
        if (on) {
          on = false;
          await f();
        }
      });
      this.changed.resolve();
      this.changed = Promise.withResolvers<void>();
      return () => {
        on = false;
      };
    };
  }

  /** Resolves once the grace of file `id`'s room is under way: the server saw its last socket go. */
  async started(id: string): Promise<void> {
    while (!live(state).graces.has(id)) await this.changed.promise;
  }

  /** Ends every grace under way, and resolves once their rooms are closed. */
  async endAll(): Promise<void> {
    await Promise.all(this.ends.splice(0).map((end) => end()));
  }

  async restore(): Promise<void> {
    live(state).later = this.was;
    await this.endAll();
  }
}

/** Counts the seed parses by file name (the pool's `drive.liveBase`). */
class CountedParses {
  private readonly by = new Map<string, number>();
  private readonly was = live(state).parse;

  constructor() {
    const was = this.was;
    live(state).parse = (kind, seed, name) => {
      this.by.set(name, this.of(name) + 1);
      return was(kind, seed, name);
    };
  }

  of(name: string): number {
    return this.by.get(name) ?? 0;
  }

  restore(): void {
    live(state).parse = this.was;
  }
}

async function contentOf(as: string, item: string): Promise<Uint8Array> {
  const res = await ask(as, "GET", `/items/${enc(item)}/content`);
  return new Uint8Array(await res.res.arrayBuffer());
}

async function versions(item: string): Promise<number> {
  return (await ask(ADA, "GET", `/items/${enc(item)}/versions`)).json.items.length as number;
}

describe.skipIf(skip)("live drive files", () => {
  const clients: Client[] = [];
  const open = (item: string, person: string): Client => {
    const c = new Client(item, person);
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    temp = await TempDb.create();
    if (temp === null) throw new Error("OMZ_TEST_DATABASE_URL is not set");
    const drive = spec();
    const withLive = {
      ...drive,
      routes: (st: AppState) => {
        const out = new Hono<OmzEnv>();
        out.route("/", drive.routes(st));
        out.route("/", routes(st));
        return out;
      },
    };
    state = testState([peopleSpec(), notifySpec(), withLive], { authenticator: byBearer });
    await state.attachDb(await temp.connect());
    const sql = state.db().sql;
    const [made] = await sql.unsafe<{ t: string | null }[]>("SELECT to_regclass('omz.drive_live_files')::text AS t");
    if (made?.t === null || made?.t === undefined) await sql.unsafe(m18001);
    for (const [id, person] of Object.entries(PEOPLE)) {
      await sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, `${person.name.split(" ")[0]?.toLowerCase()}@example.com`, person.name]);
    }
    engine = new FakeEngine();
    for (const [id, person] of Object.entries(PEOPLE)) engine.names.set(id, { name: person.name, email: null });
    setConnector(() => Promise.resolve(engine));
    app = moduleApp(state, [withLive]);
    // Rooms close as their last socket goes, unless a test holds their grace.
    live(state).grace = 0;
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => app.fetch(req, { server: srv }), websocket });
    base = `ws://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    for (const c of clients) c.close();
    await stop(state);
    await server?.stop(true);
    setConnector(null);
    await state?.db().close();
    await temp?.drop();
    temp = null;
  });

  test("a socket joins its file's room: the epoch first, the base it is built on, the omz map", async () => {
    const file = await upload(ADA, "notes.pdf", "%PDF-1.4 a stand-in");
    const ada = await open(file.id, ADA).ready();
    expect(ada.epoch).not.toBeNull();
    expect(ada.omz().get("epoch")).toBe(ada.epoch);
    expect(ada.omz().get("kind")).toBe("pdf");
    expect(ada.omz().get("snapshot")).toBe("server");
    expect(ada.omz().get("seeded")).toBe(false);
    expect(ada.omz().get("etag")).toBe(file.etag);
    const seed = await ask(ADA, "GET", `/items/${enc(file.id)}/live/base`);
    expect(seed.status).toBe(200);
    expect(seed.res.headers.get("x-live-epoch")).toBe(ada.epoch);
    expect(await seed.res.text()).toBe("%PDF-1.4 a stand-in");
    ada.close();
  });

  test("two editors sync; a viewer reads along but cannot write, and its presence still shows", async () => {
    const { createDocx } = await import("@stll/folio-core/server");
    const { createDocumentWithText } = await import("@stll/folio-core/utils/createDocument");
    // A Word room: what its peers write outside Folio's journal is relayed but changes nothing in the file.
    const file = await upload(ADA, "Shared.docx", new Uint8Array(await createDocx(createDocumentWithText("Shared"))));
    await share(file.id, BO, "editor");
    await share(file.id, CLEO, "viewer");
    const ada = await open(file.id, ADA).ready();
    const bo = await open(file.id, BO).ready();
    const cleo = await open(file.id, CLEO).ready();
    ada.doc.getText("t").insert(0, "hello");
    await until(() => bo.doc.getText("t").toString() === "hello" && cleo.doc.getText("t").toString() === "hello");
    bo.doc.getText("t").insert(5, " world");
    await until(() => ada.doc.getText("t").toString() === "hello world");
    cleo.doc.getText("t").insert(0, "VIEWER ");
    await Bun.sleep(200);
    expect(ada.doc.getText("t").toString()).toBe("hello world");
    expect(bo.doc.getText("t").toString()).toBe("hello world");
    await until(() => [...ada.awareness.getStates().values()].some((s) => (s as any).user?.id === CLEO));
    expect(ada.omz().get("dirty")).toBe(false);
    for (const c of [ada, bo, cleo]) c.close();
  });

  test("no access is refused before the upgrade; too many sockets is 429", async () => {
    const file = await upload(ADA, "private.pdf", "secret");
    const dee = open(file.id, DEE);
    await until(() => dee.closed !== null);
    expect(dee.opened).toBe(false);
    const refused = await ask(DEE, "GET", `/items/${enc(file.id)}/live`, undefined, { upgrade: "websocket", connection: "upgrade" });
    expect(refused.status).toBe(404);
    expect((await ask(ADA, "GET", `/items/${enc(file.id)}/live`)).json.error.code).toBe("drive_not_websocket");
    const many = Array.from({ length: MAX_SOCKETS_PER_PERSON_FILE }, () => open(file.id, ADA));
    await Promise.all(many.map((c) => c.ready()));
    const extra = open(file.id, ADA);
    await until(() => extra.closed !== null);
    expect(extra.opened).toBe(false);
    for (const c of many) c.close();
  });

  test("lost access closes the socket (4403), a changed level asks again (4409)", async () => {
    const file = await upload(ADA, "plan.pdf", "plan");
    const boShare = await share(file.id, BO, "editor");
    const cleoShare = await share(file.id, CLEO, "editor");
    const bo = await open(file.id, BO).ready();
    const cleo = await open(file.id, CLEO).ready();
    expect((await ask(ADA, "DELETE", `/items/${enc(file.id)}/shares/${enc(boShare)}`)).status).toBe(204);
    expect((await ask(ADA, "PATCH", `/items/${enc(file.id)}/shares/${enc(cleoShare)}`, { role: "viewer" })).status).toBe(200);
    await recheck(state, [file.id]);
    await until(() => bo.closed !== null && cleo.closed !== null);
    expect(bo.closed).toBe(4403);
    expect(cleo.closed).toBe(4409);
  });

  test("an editor is elected to fill a slide room; when it leaves before filling, the next editor takes over", async () => {
    const file = await upload(ADA, "slides.pptx", "pptx stand-in");
    await share(file.id, BO, "editor");
    await share(file.id, CLEO, "viewer");
    const ada = await open(file.id, ADA).ready();
    const cleo = await open(file.id, CLEO).ready();
    await until(() => ada.omz().get("leader") === ada.doc.clientID);
    expect(ada.omz().get("seeded")).toBe(false);
    const bo = await open(file.id, BO).ready();
    await Bun.sleep(100);
    expect(bo.omz().get("leader")).toBe(ada.doc.clientID);
    ada.close();
    await until(() => bo.omz().get("leader") === bo.doc.clientID);
    expect(cleo.omz().get("leader")).not.toBe(cleo.doc.clientID);
    // The fill is the file itself: not a change, and the room needs no leader after it.
    bo.doc.transact(() => {
      bo.doc.getArray("pptx:slides").push(["one"]);
      bo.omz().set("seeded", true);
    });
    await until(() => cleo.omz().get("seeded") === true && cleo.doc.getArray("pptx:slides").length === 1 && cleo.omz().get("leader") === null);
    await Bun.sleep(100);
    expect(bo.omz().get("dirty")).toBe(false);
    bo.close();
    cleo.close();
  });

  test("a leader that leaves halfway through filling: the room starts over, empty, with a new epoch", async () => {
    const file = await upload(ADA, "half.pptx", "pptx stand-in");
    await share(file.id, BO, "editor");
    const ada = await open(file.id, ADA).ready();
    await until(() => ada.omz().get("leader") === ada.doc.clientID);
    const bo = await open(file.id, BO).ready();
    ada.doc.getArray("pptx:slides").push(["half"]);
    await until(() => bo.doc.getArray("pptx:slides").length === 1);
    ada.close();
    await until(() => bo.closed !== null);
    expect(bo.closed).toBe(RESEEDED);
    const again = await open(file.id, BO).ready();
    expect(again.epoch).not.toBe(bo.epoch);
    expect(again.doc.getArray("pptx:slides").length).toBe(0);
    await until(() => again.omz().get("leader") === again.doc.clientID);
    again.doc.getArray("pptx:slides").push(["half again"]);
    again.close();
    // Nobody left: the next one in finds a fresh room too.
    await until(() => fileRoomOf(file.id) === null);
    const third = await open(file.id, ADA).ready();
    expect(third.epoch).not.toBe(again.epoch);
    expect(third.doc.getArray("pptx:slides").length).toBe(0);
    third.close();
  });

  test("a slide room: filled by its leader, saved by the server when the last one leaves", async () => {
    const deck = await PresentationBuilder.create({ creator: "", title: "", now: new Date("2026-01-01T00:00:00Z") });
    for (const title of ["One", "Two", "Three"]) deck.data.slides.push(deck.createSlide("Title Slide").addPlaceholder("ctrTitle" as never, title).build());
    const file = await upload(ADA, "Deck.pptx", new Uint8Array(await deck.handler.save(deck.data.slides)));
    const ada = await open(file.id, ADA).ready();
    await until(() => ada.omz().get("leader") === ada.doc.clientID);
    const seed = new Uint8Array(await (await ask(ADA, "GET", `/items/${enc(file.id)}/live/base`)).res.arrayBuffer());
    const loaded = await new PptxHandler().load(seed.slice().buffer);
    const factories = { createMap: () => new Y.Map(), createArray: () => new Y.Array(), createText: () => new Y.Text() };
    writeSlidesToYDoc(loaded.slides, ada.doc as never, factories as never);
    ada.omz().set("seeded", true);
    await until(() => ada.omz().get("leader") === null);
    await Bun.sleep(100);
    expect(ada.omz().get("dirty")).toBe(false);
    ada.doc.getArray("pptx:slides").delete(2, 1);
    await until(() => ada.omz().get("dirty") === true);
    ada.close();
    const end = performance.now() + 10_000;
    while ((await versions(file.id)) === 0 && performance.now() < end) await Bun.sleep(20);
    const back = await new PptxHandler().load((await contentOf(ADA, file.id)).slice().buffer);
    expect(back.slides.length).toBe(2);
    expect(JSON.stringify(back.slides)).toContain("Two");
    expect(JSON.stringify(back.slides)).not.toContain("Three");
  });

  test("a PDF room: its annotations are written into the file; a read from before a save is not an outside change", async () => {
    const file = await upload(ADA, "Board.pdf", makePdf(2, "Example note"));
    const ada = await open(file.id, ADA).ready();
    await until(() => ada.omz().get("leader") === ada.doc.clientID);
    const annotations = ada.doc.getMap<Record<string, unknown>>(PDF_ANNOTATIONS);
    const found = await pdfAnnotations(makePdf(2, "Example note"));
    ada.doc.transact(() => {
      for (const one of found) annotations.set(one["id"] as string, one);
      ada.omz().set("seeded", true);
    });
    await until(() => ada.omz().get("leader") === null);
    const first = found[0] as Record<string, unknown>;
    annotations.set(first["id"] as string, { ...first, contents: "Changed note" });
    annotations.set("n2", { id: "n2", type: 1, pageIndex: 1, rect: { origin: { x: 300, y: 60 }, size: { width: 24, height: 24 } }, contents: "Second note", strokeColor: "#f2c94c", color: "#f2c94c", opacity: 1 });
    await until(() => ada.omz().get("dirty") === true);
    const saved = await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
    expect([saved.status, saved.json.saved]).toEqual([200, true]);
    await until(() => ada.omz().get("etag") === saved.json.item.etag && ada.omz().get("dirty") === false);
    const back = await pdfAnnotations(await contentOf(ADA, file.id));
    expect(back.map((a) => `${a["pageIndex"]}:${a["contents"]}`).toSorted()).toEqual(["0:Changed note", "1:Second note"]);
    expect(await versions(file.id)).toBe(1);
    // A read from before the save still shows the old etag: that is not a change outside the room.
    fileRoomOf(file.id)?.noteEtag(file.etag, ADA);
    await Bun.sleep(200);
    expect(ada.closed).toBeNull();
    ada.close();
  });

  test("a Word room: the server's authority sequences an edit, a save writes it into the file", async () => {
    const { createDocx, extractDocxText, FolioDocxReviewer } = await import("@stll/folio-core/server");
    const { createDocumentWithText } = await import("@stll/folio-core/utils/createDocument");
    const { openCanonicalYjsRoom } = await import("@stll/folio-core/controller/canonicalYjsRoom");
    const { DOCUMENT_OP_SCHEMA_VERSION } = await import("@stll/docx-core/ops");
    const bytes = new Uint8Array(await createDocx(createDocumentWithText("Hello there")));
    const file = await upload(ADA, "Report.docx", bytes);
    await share(file.id, BO, "editor");
    const seed = new Uint8Array(await (await ask(BO, "GET", `/items/${enc(file.id)}/live/base`)).res.arrayBuffer());
    const room = await FolioDocxReviewer.openRoomBase(seed.buffer as ArrayBuffer);
    const para = JSON.stringify(room.document).match(/"paraId":"([0-9A-F]{8})"/u)?.[1] as string;
    const bo = await open(file.id, BO).ready();
    expect(bo.omz().get("snapshot")).toBe("server");
    const t = openCanonicalYjsRoom({ doc: bo.doc, snapshot: room.snapshot });
    const lease = await t.grantIdLease(BO);
    expect(lease.isOk()).toBe(true);
    const out = await t.submit({
      schema: DOCUMENT_OP_SCHEMA_VERSION,
      opId: "op-1",
      actor: BO,
      baseRev: 0,
      ops: [{ type: "insertText", at: { story: "main", blockId: para, offset: 0 }, text: "Live ", runProps: "inherit" } as never],
    });
    expect(out.type).toBe("ack");
    await until(() => bo.omz().get("dirty") === true);
    const saved = await ask(BO, "POST", `/items/${enc(file.id)}/live/save`);
    expect([saved.status, saved.json.saved]).toEqual([200, true]);
    const text = JSON.stringify(await extractDocxText((await contentOf(ADA, file.id)).buffer as ArrayBuffer));
    expect(text).toContain("Live Hello there");
    await until(() => bo.omz().get("dirty") === false && bo.omz().get("etag") === saved.json.item.etag);
    expect(bo.omz().get("savedBy")).toBe(BO);
    t.close();
    bo.close();
  });

  test("a Word room outlives its peers: stored, out of memory, reopened, the authority carries on from its journal", async () => {
    const { createDocx, extractDocxText, FolioDocxReviewer } = await import("@stll/folio-core/server");
    const { createDocumentWithText } = await import("@stll/folio-core/utils/createDocument");
    const { openCanonicalYjsRoom } = await import("@stll/folio-core/controller/canonicalYjsRoom");
    const { DOCUMENT_OP_SCHEMA_VERSION } = await import("@stll/docx-core/ops");
    const file = await upload(ADA, "Minutes.docx", new Uint8Array(await createDocx(createDocumentWithText("Agenda"))));
    const seed = new Uint8Array(await (await ask(ADA, "GET", `/items/${enc(file.id)}/live/base`)).res.arrayBuffer());
    const room = await FolioDocxReviewer.openRoomBase(seed.buffer as ArrayBuffer);
    const para = JSON.stringify(room.document).match(/"paraId":"([0-9A-F]{8})"/u)?.[1] as string;
    const edit = async (c: Client, opId: string, baseRev: number, offset: number, text: string): Promise<void> => {
      const t = openCanonicalYjsRoom({ doc: c.doc, snapshot: room.snapshot });
      expect((await t.grantIdLease(ADA)).isOk()).toBe(true);
      const op = { type: "insertText", at: { story: "main", blockId: para, offset }, text, runProps: "inherit" } as never;
      const out = await t.submit({ schema: DOCUMENT_OP_SCHEMA_VERSION, opId, actor: ADA, baseRev, ops: [op] });
      expect(out.type).toBe("ack");
      t.close();
    };
    const first = await open(file.id, ADA).ready();
    await edit(first, "op-1", 0, 6, " one");
    first.close();
    await until(() => fileRoomOf(file.id) === null);
    await until(() => rooms(state).evictNow(file.id));
    expect(rooms(state).peek(file.id)).toBeNull();
    const second = await open(file.id, ADA).ready();
    expect(second.epoch).toBe(first.epoch);
    await edit(second, "op-2", 1, 10, " two");
    const saved = await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
    expect(saved.json.saved).toBe(true);
    expect(JSON.stringify(await extractDocxText((await contentOf(ADA, file.id)).buffer as ArrayBuffer))).toContain("Agenda one two");
    second.close();
  });

  test("a spreadsheet room is seeded by the server, and the last one out saves it", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("name,count\nada,1\nbo,2\n"));
    const file = await upload(ADA, "Counts.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const ada = await open(file.id, ADA).ready();
    expect(ada.omz().get("seeded")).toBe(true);
    const book = readSharedWorkbook(ada.doc, seedBook);
    expect(book.sheets[0]?.rows.get(1)?.get(0)?.value).toBe("ada");
    book.sheets[0]?.rows.get(1)?.set(1, { value: 41 });
    writeSharedWorkbook(ada.doc, book);
    await until(() => ada.omz().get("dirty") === true);
    const before = await versions(file.id);
    ada.close();
    const dirty = async (): Promise<boolean | undefined> =>
      (await state.db().sql.unsafe<{ dirty: boolean }[]>("SELECT dirty FROM omz.drive_live_files WHERE item_id = $1", [file.id]))[0]?.dirty;
    // The row's mark is written after the change lands: wait for the version first, then for the mark to clear.
    const end = performance.now() + 10_000;
    while ((await versions(file.id)) === before && performance.now() < end) await Bun.sleep(20);
    while ((await dirty()) !== false && performance.now() < end) await Bun.sleep(20);
    expect(await dirty()).toBe(false);
    expect(await versions(file.id)).toBe(before + 1);
    const back = await loadWorkbook(await contentOf(ADA, file.id));
    expect(back.sheets[0]?.rows.get(1)?.get(1)?.value).toBe(41);
  });

  test("a spreadsheet room names what the server's seed wrote; nobody else wrote anything but the omz map", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const file = await upload(ADA, "Seed.xlsx", await saveWorkbook(await loadWorkbook(new TextEncoder().encode("name,count\nada,1\n")), "xlsx"));
    const ada = await open(file.id, ADA).ready();
    const seed = (ada.omz().get("seed") ?? {}) as Record<string, number>;
    const held = Y.decodeStateVector(Y.encodeStateVector(ada.doc));
    const seeders = Object.keys(seed).map(Number);
    expect(seeders.length).toBe(1);
    for (const client of seeders) expect(held.get(client)).toBe(seed[String(client)]);
    expect([...held.keys()].filter((client) => !seeders.includes(client))).toEqual([SERVER_CLIENT]);
    // The bytes it was parsed from are named too: the editor's live/base read of this room.
    const bytes = new Uint8Array(await (await ask(ADA, "GET", `/items/${enc(file.id)}/live/base`)).res.arrayBuffer());
    expect(ada.omz().get("seedSha256")).toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    ada.close();
  });

  test("a CSV room keeps every field as written and the file's own dialect; an unedited one saves byte for byte", async () => {
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const text = "id;code;dial;name;big;sci;mon\n1;004;+93;Alpha;12345678901234567;1E5;JAN1\n2;020;+376;\"Beta; Gamma\";7;2.5;3\n";
    const plain = await upload(ADA, "codes.csv", text);
    const ada = await open(plain.id, ADA).ready();
    expect(ada.omz().get("kind")).toBe("csv");
    const book = readSharedWorkbook(ada.doc, csvWorkbook(new TextEncoder().encode(text), "codes.csv"));
    expect(book.sheets[0]?.rows.get(1)?.get(1)?.value).toBe("004");
    book.sheets[0]?.rows.get(1)?.set(3, { value: "Alef" });
    writeSharedWorkbook(ada.doc, book);
    await until(() => ada.omz().get("dirty") === true);
    expect((await ask(ADA, "POST", `/items/${enc(plain.id)}/live/save`)).json.saved).toBe(true);
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(await contentOf(ADA, plain.id))).toBe(text.replace("Alpha", "Alef"));
    ada.close();

    // A byte-order mark and CRLF line ends stay; nothing edited, nothing changes.
    const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("a,b\r\n007,1E5\r\n")]);
    const file = await upload(ADA, "marked.csv", marked);
    const room = await open(file.id, ADA).ready();
    const held = fileRoomOf(file.id)?.state() ?? new Uint8Array();
    expect(await exportFile("csv", marked, held, "marked.csv")).toEqual(marked);
    room.close();
  });

  test("a file changed outside the room: the live changes are kept as a copy and the room re-seeds", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("city\nOslo\n"));
    const file = await upload(ADA, "Cities.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const ada = await open(file.id, ADA).ready();
    const firstEpoch = ada.epoch;
    const book = readSharedWorkbook(ada.doc, seedBook);
    book.sheets[0]?.rows.get(1)?.set(0, { value: "Lima" });
    writeSharedWorkbook(ada.doc, book);
    await until(() => ada.omz().get("dirty") === true);
    // Someone uploads a new version outside the room (sync, an agent, the CLI).
    const outside = await saveWorkbook(await loadWorkbook(new TextEncoder().encode("city\nQuito\n")), "xlsx");
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(outside)]));
    expect((await ask(ADA, "PUT", `/items/${enc(file.id)}/content`, form)).status).toBe(200);
    const saved = await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
    expect(saved.status).toBe(200);
    expect(saved.json.saved).toBe(false);
    expect(saved.json.copy.name).toBe("Cities (Ada's copy).xlsx");
    const copy = await loadWorkbook(await contentOf(ADA, saved.json.copy.id));
    expect(copy.sheets[0]?.rows.get(1)?.get(0)?.value).toBe("Lima");
    const original = await loadWorkbook(await contentOf(ADA, file.id));
    expect(original.sheets[0]?.rows.get(1)?.get(0)?.value).toBe("Quito");
    await until(() => ada.closed !== null);
    expect(ada.closed).toBe(RESEEDED);
    const again = await open(file.id, ADA).ready();
    expect(again.epoch).not.toBe(firstEpoch);
    const fresh = readSharedWorkbook(again.doc, original);
    expect(fresh.sheets[0]?.rows.get(1)?.get(0)?.value).toBe("Quito");
    expect(again.omz().get("dirty")).toBe(false);
    expect(again.omz().get("kept")).toEqual({ id: saved.json.copy.id, name: "Cities (Ada's copy).xlsx" });
    // Only one copy: nothing else was kept for this room.
    const names = ((await ask(ADA, "GET", "/items")).json.items as any[]).map((i) => i.name).filter((n: string) => n.startsWith("Cities ("));
    expect(names).toEqual(["Cities (Ada's copy).xlsx"]);
    // The next snapshot clears the note.
    const kept = readSharedWorkbook(again.doc, original);
    kept.sheets[0]?.rows.get(1)?.set(0, { value: "Bogota" });
    writeSharedWorkbook(again.doc, kept);
    await until(() => again.omz().get("dirty") === true);
    expect((await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`)).json.saved).toBe(true);
    await until(() => again.omz().get("kept") === null);
    again.close();
  });

  test("after a keep-both, two clients reconnecting at once share one server copy and both see the copy's name", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("town\nBern\n"));
    const file = await upload(ADA, "Towns.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const ada = await open(file.id, ADA).ready();
    const book = readSharedWorkbook(ada.doc, seedBook);
    book.sheets[0]?.rows.get(1)?.set(0, { value: "Riga" });
    writeSharedWorkbook(ada.doc, book);
    await until(() => ada.omz().get("dirty") === true);
    const outside = await saveWorkbook(await loadWorkbook(new TextEncoder().encode("town\nTurin\n")), "xlsx");
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(outside)]));
    expect((await ask(ADA, "PUT", `/items/${enc(file.id)}/content`, form)).status).toBe(200);
    const saved = await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
    expect(saved.json.saved).toBe(false);
    await until(() => ada.closed !== null);
    const [one, two] = await Promise.all([open(file.id, ADA).ready(), open(file.id, ADA).ready()]);
    const fr = fileRoomOf(file.id);
    expect(fr?.peer.doc.clientID).toBe(SERVER_CLIENT);
    const kept = { id: saved.json.copy.id, name: "Towns (Ada's copy).xlsx" };
    expect(one.omz().get("kept")).toEqual(kept);
    expect(two.omz().get("kept")).toEqual(kept);
    expect(fileRoomOf(file.id)).toBe(fr);
    one.close();
    two.close();
  });

  test("a room opened again before the next save still names the kept copy, with the server's own client id; the save clears it", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("lake\nComo\n"));
    const file = await upload(ADA, "Lakes.xlsx", await saveWorkbook(seedBook, "xlsx"));
    // What a keep-both leaves for the re-seeded room.
    const kept = { id: "copy-of-lakes", name: "Lakes (Ada's copy).xlsx" };
    live(state).kept.set(file.id, kept);
    const one = await open(file.id, ADA).ready();
    const first = fileRoomOf(file.id);
    expect(one.omz().get("kept")).toEqual(kept);
    // The last socket goes, the room closes; the next opening is a new server copy on the room it wrote to.
    one.close();
    await until(() => fileRoomOf(file.id) === null);
    const two = await open(file.id, ADA).ready();
    const second = fileRoomOf(file.id);
    expect(second).not.toBe(first);
    expect(second?.peer.doc.clientID).toBe(SERVER_CLIENT);
    expect(two.omz().get("kept")).toEqual(kept);
    const next = readSharedWorkbook(two.doc, seedBook);
    next.sheets[0]?.rows.get(1)?.set(0, { value: "Garda" });
    writeSharedWorkbook(two.doc, next);
    await until(() => two.omz().get("dirty") === true);
    expect((await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`)).json.saved).toBe(true);
    await until(() => two.omz().get("kept") === null);
    expect(live(state).kept.has(file.id)).toBe(false);
    two.close();
  });

  test("a socket whose room re-seeds between its opening and its joining joins the new room, never the old one", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const file = await upload(ADA, "Rivers.xlsx", await saveWorkbook(await loadWorkbook(new TextEncoder().encode("river\nRhine\n")), "xlsx"));
    const ada = await open(file.id, ADA).ready();
    const old = fileRoomOf(file.id);
    const oldRoom = rooms(state).peek(file.id);
    if (old === null || oldRoom === null) throw new Error("no room");
    // The next read of the room (the joining socket's) waits for an outside change to re-seed it.
    const read = oldRoom.read.bind(oldRoom);
    let armed = true;
    oldRoom.read = async (signal?: AbortSignal) => {
      const out = await read(signal);
      if (armed) {
        armed = false;
        const outside = await saveWorkbook(await loadWorkbook(new TextEncoder().encode("river\nRhone\n")), "xlsx");
        const form = new FormData();
        form.append("file", new Blob([Buffer.from(outside)]));
        expect((await ask(ADA, "PUT", `/items/${enc(file.id)}/content`, form)).status).toBe(200);
        await until(() => oldRoom.evicted);
      }
      return out;
    };
    const again = await open(file.id, ADA).ready();
    expect(armed).toBe(false);
    expect(ada.closed).toBe(RESEEDED);
    const now = fileRoomOf(file.id);
    expect(now).not.toBe(old);
    expect(now?.closed).toBe(false);
    expect(rooms(state).peek(file.id)).not.toBe(oldRoom);
    expect(again.epoch).toBe(now?.file.epoch ?? "");
    expect(again.omz().get("epoch")).toBe(now?.file.epoch ?? "");
    again.close();
  });

  test("two editors, one with unsaved edits, the other replaces the file: the copy is hers, next to the file, and her clients are told", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("plan\nstart\n"));
    const file = await upload(ADA, "Plan.xlsx", await saveWorkbook(seedBook, "xlsx"));
    await share(file.id, BO, "editor");
    await share(file.id, CLEO, "editor");
    // Cleo, an editor who never types, is in the room first.
    const cleo = await open(file.id, CLEO).ready();
    const bo = await open(file.id, BO).ready();
    const ada = await open(file.id, ADA).ready();
    // Ada types; the room holds her change, the file does not.
    const book = readSharedWorkbook(ada.doc, seedBook);
    book.sheets[0]?.rows.get(1)?.set(0, { value: "Ada's plan" });
    writeSharedWorkbook(ada.doc, book);
    await until(() => ada.omz().get("dirty") === true && bo.omz().get("dirty") === true);
    // Bo replaces the file with an upload.
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(await saveWorkbook(await loadWorkbook(new TextEncoder().encode("plan\nBo's upload\n")), "xlsx"))]));
    expect((await ask(BO, "PUT", `/items/${enc(file.id)}/content`, form)).status).toBe(200);
    await until(() => ada.closed !== null && bo.closed !== null && cleo.closed !== null);
    expect([ada.closed, bo.closed, cleo.closed]).toEqual([RESEEDED, RESEEDED, RESEEDED]);
    // Ada's clients come back to the new room, which names her copy.
    const again = await open(file.id, ADA).ready();
    expect(again.epoch).not.toBe(ada.epoch);
    const kept = again.omz().get("kept") as { id: string; name: string } | null;
    expect(kept?.name).toBe("Plan (Ada's copy).xlsx");
    const boAgain = await open(file.id, BO).ready();
    expect(boAgain.omz().get("kept")).toEqual(kept);
    // The copy is Ada's, next to the file in her drive, with her edit; Bo got none.
    const copy = await ask(ADA, "GET", `/items/${enc(kept?.id ?? "")}`);
    expect(copy.status).toBe(200);
    expect(copy.json.parent_id).toBe(file.parent_id);
    expect(copy.json.drive_id).toBe(file.drive_id);
    expect((await loadWorkbook(await contentOf(ADA, copy.json.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("Ada's plan");
    expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("Bo's upload");
    const bos = ((await ask(BO, "GET", "/items")).json.items as any[]).map((i) => i.name as string);
    expect(bos.filter((n) => n.startsWith("Plan ("))).toEqual([]);
    const adas = ((await ask(ADA, "GET", "/items")).json.items as any[]).map((i) => i.name as string);
    expect(adas.filter((n) => n.startsWith("Plan ("))).toEqual(["Plan (Ada's copy).xlsx"]);
    // Ada is told wherever she is (a notice opening the copy); Bo, who replaced it, and Cleo, who typed nothing, are not.
    const told = await state
      .db()
      .sql.unsafe<{ person_id: string; url: string | null }[]>(
        "SELECT person_id::text AS person_id, url FROM omz.notify_inbox WHERE data->>'event' = 'drive.kept' AND data->>'item_id' = $1",
        [kept?.id ?? ""],
      );
    expect(told.map((t) => t.person_id)).toEqual([ADA]);
    again.close();
    boAgain.close();
  });

  test("a save is written as the editor whose change it saves, whoever asked for it or was in the room first", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("who\nnobody\n"));
    const file = await upload(ADA, "Rota.xlsx", await saveWorkbook(seedBook, "xlsx"));
    await share(file.id, BO, "editor");
    const ada = await open(file.id, ADA).ready();
    const bo = await open(file.id, BO).ready();
    const edit = async (value: string): Promise<void> => {
      const book = readSharedWorkbook(bo.doc, seedBook);
      book.sheets[0]?.rows.get(1)?.set(0, { value });
      writeSharedWorkbook(bo.doc, book);
      await until(() => ada.omz().get("dirty") === true);
    };
    // Bo types and Ada asks for the save (her window closing): the version is Bo's.
    await edit("Bo");
    const asked = await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
    expect([asked.status, asked.json.saved, asked.json.item.modified_by]).toEqual([200, true, "Bo Example"]);
    await until(() => ada.omz().get("savedBy") === BO && ada.omz().get("dirty") === false);
    // Bo types again and the server saves after a quiet spell: Bo's again, though Ada came first.
    timing.idle = 100;
    try {
      await edit("Bo again");
      const before = ada.omz().get("savedAt");
      await until(() => ada.omz().get("dirty") === false && ada.omz().get("savedAt") !== before);
    } finally {
      timing.idle = 30_000;
    }
    expect(ada.omz().get("savedBy")).toBe(BO);
    expect(await versions(file.id)).toBe(2);
    expect((await ask(ADA, "GET", `/items/${enc(file.id)}`)).json.modified_by).toBe("Bo Example");
    ada.close();
    bo.close();
  });

  test("a server room saves itself after a quiet spell; a viewer cannot save", async () => {
    timing.idle = 100;
    try {
      const { createDocx, extractDocxText, FolioDocxReviewer } = await import("@stll/folio-core/server");
      const { createDocumentWithText } = await import("@stll/folio-core/utils/createDocument");
      const { openCanonicalYjsRoom } = await import("@stll/folio-core/controller/canonicalYjsRoom");
      const { DOCUMENT_OP_SCHEMA_VERSION } = await import("@stll/docx-core/ops");
      const file = await upload(ADA, "Memo.docx", new Uint8Array(await createDocx(createDocumentWithText("Body"))));
      await share(file.id, CLEO, "viewer");
      expect((await ask(CLEO, "POST", `/items/${enc(file.id)}/live/save`)).status).toBe(403);
      const room = await FolioDocxReviewer.openRoomBase((await contentOf(ADA, file.id)).buffer as ArrayBuffer);
      const para = JSON.stringify(room.document).match(/"paraId":"([0-9A-F]{8})"/u)?.[1] as string;
      const ada = await open(file.id, ADA).ready();
      const t = openCanonicalYjsRoom({ doc: ada.doc, snapshot: room.snapshot });
      expect((await t.grantIdLease(ADA)).isOk()).toBe(true);
      // A lease alone changes nothing in the file: no version for it.
      await Bun.sleep(300);
      expect(await versions(file.id)).toBe(0);
      const op = { type: "insertText", at: { story: "main", blockId: para, offset: 4 }, text: " text", runProps: "inherit" } as never;
      expect((await t.submit({ schema: DOCUMENT_OP_SCHEMA_VERSION, opId: "op-1", actor: ADA, baseRev: 0, ops: [op] })).type).toBe("ack");
      await until(() => ada.omz().get("dirty") === false && ada.omz().get("savedBy") === ADA);
      expect(await versions(file.id)).toBe(1);
      expect(JSON.stringify(await extractDocxText((await contentOf(ADA, file.id)).buffer as ArrayBuffer))).toContain("Body text");
      t.close();
      ada.close();
    } finally {
      timing.idle = 30_000;
    }
  });

  test("outside changes seen on the sweep: a clean room re-seeds; a dirty one keeps its changes as a copy first", async () => {
    const clean = await upload(ADA, "clean.pdf", "one");
    const a1 = await open(clean.id, ADA).ready();
    const before = a1.epoch;
    await engine.replaceContent({ kind: "person", person: ADA }, clean.id, new TextEncoder().encode("two"));
    await recheck(state, [clean.id]);
    await until(() => a1.closed !== null);
    expect(a1.closed).toBe(RESEEDED);
    const a2 = await open(clean.id, ADA).ready();
    expect(a2.epoch).not.toBe(before);
    expect(await (await ask(ADA, "GET", `/items/${enc(clean.id)}/live/base`)).res.text()).toBe("two");
    a2.close();

    // Bo edits a file only shared with him: his copy goes to his own drive.
    const file = await upload(ADA, "whiteboard.pdf", makePdf(1, "Note"));
    await share(file.id, BO, "editor");
    const bo = await open(file.id, BO).ready();
    await until(() => bo.omz().get("leader") === bo.doc.clientID);
    const own = await pdfAnnotations(makePdf(1, "Note"));
    bo.doc.transact(() => {
      for (const one of own) bo.doc.getMap(PDF_ANNOTATIONS).set(one["id"] as string, one);
      bo.omz().set("seeded", true);
    });
    bo.doc.getMap(PDF_ANNOTATIONS).set("b1", { id: "b1", type: 1, pageIndex: 0, rect: { origin: { x: 300, y: 60 }, size: { width: 24, height: 24 } }, contents: "Bo's note", strokeColor: "#f2c94c", color: "#f2c94c", opacity: 1 });
    await until(() => bo.omz().get("dirty") === true);
    const outside = await engine.replaceContent({ kind: "person", person: ADA }, file.id, makePdf(1, "Changed elsewhere"));
    await recheck(state, [file.id]);
    await until(() => bo.closed !== null);
    expect(bo.closed).toBe(RESEEDED);
    // The new room names the copy; it is made from the room as stored at its end, before the new room opens.
    const back = await open(file.id, BO).ready();
    expect(back.epoch).not.toBe(bo.epoch);
    expect(back.omz().get("kept")).toMatchObject({ name: "whiteboard (Bo's copy).pdf" });
    const mine = await ask(BO, "GET", "/items");
    const copy = (mine.json.items as any[]).find((i) => i.name === "whiteboard (Bo's copy).pdf");
    expect(copy).toBeDefined();
    expect((back.omz().get("kept") as { id: string }).id).toBe(copy.id);
    back.close();
    expect(copy.drive_id).not.toBe(outside.drive_id);
    expect((await pdfAnnotations(await contentOf(BO, copy.id))).map((a) => a["contents"]).toSorted()).toEqual(["Bo's note", "Note"]);
    expect((await pdfAnnotations(await contentOf(ADA, file.id))).map((a) => a["contents"])).toEqual(["Changed elsewhere"]);
  });

  test("a deleted file's room closes for good (4404); long-unused clean rooms are forgotten, unsaved ones never", async () => {
    const sql = state.db().sql;
    const rowOf = async (id: string) => (await sql.unsafe<{ dirty: boolean }[]>("SELECT dirty FROM omz.drive_live_files WHERE item_id = $1", [id]))[0];
    const doomed = await upload(ADA, "doomed.pdf", "x");
    const ada = await open(doomed.id, ADA).ready();
    await fileGone(state, doomed.id);
    await until(() => ada.closed !== null);
    expect(ada.closed).toBe(4404);
    expect(await rowOf(doomed.id)).toBeUndefined();

    const old = await upload(ADA, "old.pdf", "old");
    const unsaved = await upload(ADA, "unsaved.pdf", "unsaved");
    for (const f of [old, unsaved]) (await open(f.id, ADA).ready()).close();
    await until(() => fileRoomOf(old.id) === null && fileRoomOf(unsaved.id) === null);
    // Rooms still in memory are never forgotten; these two have left it.
    await until(() => rooms(state).evictNow(old.id) && rooms(state).evictNow(unsaved.id));
    await sql.unsafe("UPDATE omz.drive_live_files SET updated_at = now() - interval '40 days', dirty = (item_id = $2) WHERE item_id IN ($1, $2)", [old.id, unsaved.id]);
    const other = await upload(ADA, "other.pdf", "other");
    (await open(other.id, ADA).ready()).close();
    await until(() => fileRoomOf(other.id) === null);
    const end = performance.now() + 5_000;
    while ((await rowOf(old.id)) !== undefined && performance.now() < end) await Bun.sleep(20);
    expect(await rowOf(old.id)).toBeUndefined();
    expect((await rowOf(unsaved.id))?.dirty).toBe(true);
    expect(await rowOf(other.id)).toBeDefined();
  });

  test("snapshots of one file never overlap: saves wait for the file's lock and share one snapshot; the export runs in the blocking pool", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("item\npen\n"));
    const file = await upload(ADA, "Stock.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const ada = await open(file.id, ADA).ready();
    const book = readSharedWorkbook(ada.doc, seedBook);
    book.sheets[0]?.rows.get(1)?.set(0, { value: "ink" });
    writeSharedWorkbook(ada.doc, book);
    await until(() => ada.omz().get("dirty") === true);
    const gate = Promise.withResolvers<void>();
    const held = snapshotLock(state, file.id, () => gate.promise);
    const one = ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
    const two = ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
    await Bun.sleep(300);
    expect(await versions(file.id)).toBe(0);
    gate.resolve();
    await held;
    const [a, b] = await Promise.all([one, two]);
    expect([a.json.saved, b.json.saved]).toEqual([true, true]);
    expect(a.json.item.etag).toBe(b.json.item.etag);
    expect(await versions(file.id)).toBe(1);
    expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("ink");
    // The export is a blocking-pool task (never run on the event loop): its failure names the task.
    const failed = await exportFile("pptx", new Uint8Array(), Y.encodeStateAsUpdate(new Y.Doc()), "empty.pptx").then(
      () => null,
      (e: unknown) => e,
    );
    expect(blockingCause(failed)?.blockingTask).toBe("drive.liveExport");
    ada.close();
  });

  test("the last one out finds the file changed outside: its changes go to one copy, and the next one in is told", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("sum\n1\n"));
    const file = await upload(ADA, "Sums.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const ada = await open(file.id, ADA).ready();
    const book = readSharedWorkbook(ada.doc, seedBook);
    book.sheets[0]?.rows.get(1)?.set(0, { value: 2 });
    writeSharedWorkbook(ada.doc, book);
    await until(() => ada.omz().get("dirty") === true);
    await engine.replaceContent({ kind: "person", person: ADA }, file.id, await saveWorkbook(await loadWorkbook(new TextEncoder().encode("sum\n3\n")), "xlsx"));
    ada.close();
    await until(() => fileRoomOf(file.id) === null);
    const again = await open(file.id, ADA).ready();
    expect(again.epoch).not.toBe(ada.epoch);
    expect(again.omz().get("kept")).toMatchObject({ name: "Sums (Ada's copy).xlsx" });
    const copies = ((await ask(ADA, "GET", "/items")).json.items as any[]).filter((i) => i.name.startsWith("Sums ("));
    expect(copies.map((i) => i.name)).toEqual(["Sums (Ada's copy).xlsx"]);
    expect((await loadWorkbook(await contentOf(ADA, copies[0].id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe(2);
    expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe(3);
    expect(readSharedWorkbook(again.doc, seedBook).sheets[0]?.rows.get(1)?.get(0)?.value).toBe(3);
    again.close();
  });

  test("a room stays open for a grace once its last socket goes: a reopen within it parses nothing; then it closes and saves", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const graces = new HeldGraces();
    const parses = new CountedParses();
    try {
      const seedBook = await loadWorkbook(new TextEncoder().encode("fruit\npear\n"));
      const file = await upload(ADA, "Fruit.xlsx", await saveWorkbook(seedBook, "xlsx"));
      const one = await open(file.id, ADA).ready();
      expect(parses.of("Fruit.xlsx")).toBe(1);
      const room = fileRoomOf(file.id);
      one.close();
      await graces.started(file.id);
      // Within the grace: the same room, nothing parsed again.
      const two = await open(file.id, ADA).ready();
      expect(fileRoomOf(file.id)).toBe(room);
      expect(two.epoch).toBe(one.epoch);
      expect(parses.of("Fruit.xlsx")).toBe(1);
      const book = readSharedWorkbook(two.doc, seedBook);
      book.sheets[0]?.rows.get(1)?.set(0, { value: "plum" });
      writeSharedWorkbook(two.doc, book);
      await until(() => two.omz().get("dirty") === true);
      const before = await versions(file.id);
      two.close();
      await graces.started(file.id);
      expect(fileRoomOf(file.id)).toBe(room);
      expect(room?.claims).toBe(0);
      // The grace ends: the room is saved and closes, as the last one out did before.
      await graces.endAll();
      expect(fileRoomOf(file.id)).toBeNull();
      expect(room?.closed).toBe(true);
      expect(await versions(file.id)).toBe(before + 1);
      const row = await state.db().sql.unsafe<{ dirty: boolean }[]>("SELECT dirty FROM omz.drive_live_files WHERE item_id = $1", [file.id]);
      expect(row[0]?.dirty).toBe(false);
      expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("plum");
      // After the grace: a new server copy of the stored room, which holds the workbook: still nothing parsed.
      const three = await open(file.id, ADA).ready();
      expect(fileRoomOf(file.id)).not.toBe(room);
      expect(three.epoch).toBe(one.epoch);
      expect(parses.of("Fruit.xlsx")).toBe(1);
      expect(readSharedWorkbook(three.doc, seedBook).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("plum");
      three.close();
      await graces.started(file.id);
      await graces.endAll();
      expect(fileRoomOf(file.id)).toBeNull();
    } finally {
      await graces.restore();
      parses.restore();
    }
  });

  test("a Word room reopened within its grace keeps its authority; after it, the base kept for its epoch serves: one parse in all", async () => {
    const { createDocx, extractDocxText, FolioDocxReviewer } = await import("@stll/folio-core/server");
    const { createDocumentWithText } = await import("@stll/folio-core/utils/createDocument");
    const { openCanonicalYjsRoom } = await import("@stll/folio-core/controller/canonicalYjsRoom");
    const { DOCUMENT_OP_SCHEMA_VERSION } = await import("@stll/docx-core/ops");
    const graces = new HeldGraces();
    const parses = new CountedParses();
    try {
      const file = await upload(ADA, "Grace.docx", new Uint8Array(await createDocx(createDocumentWithText("Start"))));
      const room = await FolioDocxReviewer.openRoomBase((await contentOf(ADA, file.id)).buffer as ArrayBuffer);
      const para = JSON.stringify(room.document).match(/"paraId":"([0-9A-F]{8})"/u)?.[1] as string;
      const edit = async (c: Client, opId: string, baseRev: number, offset: number, text: string): Promise<void> => {
        const t = openCanonicalYjsRoom({ doc: c.doc, snapshot: room.snapshot });
        expect((await t.grantIdLease(ADA)).isOk()).toBe(true);
        const op = { type: "insertText", at: { story: "main", blockId: para, offset }, text, runProps: "inherit" } as never;
        expect((await t.submit({ schema: DOCUMENT_OP_SCHEMA_VERSION, opId, actor: ADA, baseRev, ops: [op] })).type).toBe("ack");
        t.close();
      };
      const one = await open(file.id, ADA).ready();
      expect(parses.of("Grace.docx")).toBe(1);
      await edit(one, "op-1", 0, 5, " one");
      const held = fileRoomOf(file.id);
      one.close();
      await graces.started(file.id);
      const two = await open(file.id, ADA).ready();
      expect(fileRoomOf(file.id)).toBe(held);
      expect(parses.of("Grace.docx")).toBe(1);
      await edit(two, "op-2", 1, 9, " two");
      two.close();
      await graces.started(file.id);
      await graces.endAll();
      expect(fileRoomOf(file.id)).toBeNull();
      expect(JSON.stringify(await extractDocxText((await contentOf(ADA, file.id)).buffer as ArrayBuffer))).toContain("Start one two");
      // After the grace: a new server copy, its authority built on the base kept for this epoch, still nothing parsed.
      const three = await open(file.id, ADA).ready();
      expect(fileRoomOf(file.id) !== null && fileRoomOf(file.id) !== held).toBe(true);
      expect(three.epoch).toBe(one.epoch);
      expect(parses.of("Grace.docx")).toBe(1);
      await edit(three, "op-3", 2, 13, " three");
      three.close();
      await graces.started(file.id);
      await graces.endAll();
      expect(JSON.stringify(await extractDocxText((await contentOf(ADA, file.id)).buffer as ArrayBuffer))).toContain("Start one two three");
    } finally {
      await graces.restore();
      parses.restore();
    }
  });

  test("live/base answers while an opening holds the file's queue, with the seed from memory; its ETag is the epoch", async () => {
    const { createDocx } = await import("@stll/folio-core/server");
    const { createDocumentWithText } = await import("@stll/folio-core/utils/createDocument");
    const bytes = new Uint8Array(await createDocx(createDocumentWithText("Queue")));
    const file = await upload(ADA, "Queue.docx", bytes);
    const graces = new HeldGraces();
    const l = live(state);
    const parse = l.parse;
    const store = rooms(state).store();
    const read = store.file.bind(store);
    let reads = 0;
    try {
      const one = await open(file.id, ADA).ready();
      one.close();
      await graces.started(file.id);
      await graces.endAll();
      expect(fileRoomOf(file.id)).toBeNull();
      // The next opening of the Word room parses its seed, as after a restart: the parse is held, and the queue with it.
      l.bases.delete(file.id);
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      l.parse = async (kind, seed, name) => {
        entered.resolve();
        await gate.promise;
        return parse(kind, seed, name);
      };
      store.file = (id) => {
        if (id === file.id) reads += 1;
        return read(id);
      };
      const two = open(file.id, ADA);
      await entered.promise;
      const seed = await ask(ADA, "GET", `/items/${enc(file.id)}/live/base`);
      expect(seed.status).toBe(200);
      expect(new Uint8Array(await seed.res.arrayBuffer())).toEqual(bytes);
      expect(seed.res.headers.get("x-live-epoch")).toBe(one.epoch);
      expect(seed.res.headers.get("etag")).toBe(`"${one.epoch}"`);
      expect(reads).toBe(0);
      expect(two.epoch).toBeNull();
      // A client that holds this epoch's seed is told so.
      const again = await ask(ADA, "GET", `/items/${enc(file.id)}/live/base`, undefined, { "if-none-match": `"${one.epoch}"` });
      expect(again.status).toBe(304);
      expect(again.res.headers.get("x-live-epoch")).toBe(one.epoch);
      gate.resolve();
      await two.ready();
      expect(two.epoch).toBe(one.epoch);
      two.close();
    } finally {
      l.parse = parse;
      Reflect.deleteProperty(store, "file");
      await graces.restore();
    }
  });

  test("five sockets and five live/base at once on a new file: one engine read, one seeding, one parse, one epoch", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const file = await upload(ADA, "Crowd.xlsx", await saveWorkbook(await loadWorkbook(new TextEncoder().encode("n\n1\n")), "xlsx"));
    const parses = new CountedParses();
    const store = rooms(state).store();
    const content = engine.content.bind(engine);
    const seed = store.seed.bind(store);
    let downloads = 0;
    let seedings = 0;
    engine.content = (who, id, version, request) => {
      if (id === file.id) downloads += 1;
      return content(who, id, version, request);
    };
    store.seed = (id, kind, name, bytes, etag) => {
      if (id === file.id) seedings += 1;
      return seed(id, kind, name, bytes, etag);
    };
    try {
      const sockets = Array.from({ length: 5 }, () => open(file.id, ADA));
      const bases = await Promise.all(Array.from({ length: 5 }, () => ask(ADA, "GET", `/items/${enc(file.id)}/live/base`)));
      await Promise.all(sockets.map((c) => c.ready()));
      expect([downloads, seedings, parses.of("Crowd.xlsx")]).toEqual([1, 1, 1]);
      expect(bases.map((b) => b.status)).toEqual([200, 200, 200, 200, 200]);
      expect(new Set([...bases.map((b) => b.res.headers.get("x-live-epoch")), ...sockets.map((c) => c.epoch)]).size).toBe(1);
      for (const c of sockets) c.close();
    } finally {
      parses.restore();
      Reflect.deleteProperty(engine, "content");
      Reflect.deleteProperty(store, "seed");
    }
  });

  test("a reopen during the last-out save takes the same room at once; the version is written all the same", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("bird\nwren\n"));
    const file = await upload(ADA, "Birds.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const graces = new HeldGraces();
    const replace = engine.replaceContent.bind(engine);
    let entered = Promise.withResolvers<void>();
    let gate = Promise.withResolvers<void>();
    engine.replaceContent = async (who, id, body, ifMatch) => {
      if (id === file.id) {
        entered.resolve();
        await gate.promise;
      }
      return replace(who, id, body, ifMatch);
    };
    const set = async (c: Client, value: string): Promise<void> => {
      const book = readSharedWorkbook(c.doc, seedBook);
      book.sheets[0]?.rows.get(1)?.set(0, { value });
      writeSharedWorkbook(c.doc, book);
      await until(() => c.omz().get("dirty") === true);
    };
    try {
      const one = await open(file.id, ADA).ready();
      const room = fileRoomOf(file.id);
      await set(one, "robin");
      // The last one out: its changes go into the file, and the engine holds that write.
      one.close();
      await entered.promise;
      const two = await open(file.id, ADA).ready();
      expect(two.epoch).toBe(one.epoch);
      expect(fileRoomOf(file.id)).toBe(room);
      expect(await versions(file.id)).toBe(0);
      gate.resolve();
      await until(() => two.omz().get("dirty") === false);
      expect(await versions(file.id)).toBe(1);
      // The grace ends while the next last-out save is held: a reopen meanwhile keeps the room open.
      entered = Promise.withResolvers<void>();
      gate = Promise.withResolvers<void>();
      await set(two, "crow");
      two.close();
      await entered.promise;
      await graces.started(file.id);
      const ending = graces.endAll();
      const three = await open(file.id, ADA).ready();
      expect(fileRoomOf(file.id)).toBe(room);
      gate.resolve();
      await ending;
      expect(fileRoomOf(file.id)).toBe(room);
      expect(room?.closed).toBe(false);
      expect(await versions(file.id)).toBe(2);
      expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("crow");
      const names = ((await ask(ADA, "GET", "/items")).json.items as any[]).map((i) => i.name as string);
      expect(names.filter((n) => n.startsWith("Birds ("))).toEqual([]);
      three.close();
    } finally {
      Reflect.deleteProperty(engine, "replaceContent");
      await graces.restore();
    }
  });

  test("an opener that read the file before the last-out save keeps the room: no re-seed, no copy", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("a,b\n1,2\n"));
    const file = await upload(ADA, "Pairs.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const graces = new HeldGraces();
    const item = engine.item.bind(engine);
    try {
      const one = await open(file.id, ADA).ready();
      const fr = fileRoomOf(file.id);
      const first = readSharedWorkbook(one.doc, seedBook);
      first.sheets[0]?.rows.get(1)?.set(0, { value: 10 });
      writeSharedWorkbook(one.doc, first);
      await until(() => fr?.dirty === true);
      // The last one out: the save moves the file's etag, then the room closes.
      one.close();
      await graces.started(file.id);
      await until(() => fr?.dirty === false);
      await graces.endAll();
      expect(fr?.closed).toBe(true);
      // The next opener's read of the file was made before that save: it still shows the old etag.
      let stale = true;
      engine.item = async (who, id) => {
        const now = await item(who, id);
        if (id !== file.id || !stale) return now;
        stale = false;
        return { ...now, etag: file.etag };
      };
      const two = await open(file.id, ADA).ready();
      expect(stale).toBe(false);
      expect(two.epoch).toBe(one.epoch);
      expect(two.omz().get("kept") ?? null).toBeNull();
      const second = readSharedWorkbook(two.doc, seedBook);
      expect(second.sheets[0]?.rows.get(1)?.get(0)?.value).toBe(10);
      second.sheets[0]?.rows.get(1)?.set(1, { value: 20 });
      writeSharedWorkbook(two.doc, second);
      await until(() => two.omz().get("dirty") === true);
      const saved = await ask(ADA, "POST", `/items/${enc(file.id)}/live/save`);
      expect([saved.status, saved.json.saved]).toEqual([200, true]);
      const back = await loadWorkbook(await contentOf(ADA, file.id));
      expect([back.sheets[0]?.rows.get(1)?.get(0)?.value, back.sheets[0]?.rows.get(1)?.get(1)?.value]).toEqual([10, 20]);
      const names = ((await ask(ADA, "GET", "/items")).json.items as any[]).map((i) => i.name as string);
      expect(names.filter((n) => n.startsWith("Pairs ("))).toEqual([]);
      two.close();
    } finally {
      Reflect.deleteProperty(engine, "item");
      await graces.restore();
    }
  });

  test("a keystroke typed while a clean room re-seeds goes to the kept copy; a clean re-seed with none keeps nothing", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("lake\nNess\n"));
    const file = await upload(ADA, "Lochs.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const outside = async (value: string): Promise<void> => {
      const form = new FormData();
      form.append("file", new Blob([Buffer.from(await saveWorkbook(await loadWorkbook(new TextEncoder().encode(`lake\n${value}\n`)), "xlsx"))]));
      expect((await ask(BO, "PUT", `/items/${enc(file.id)}/content`, form)).status).toBe(200);
    };
    const copies = async (): Promise<string[]> =>
      ((await ask(ADA, "GET", "/items")).json.items as any[]).map((i) => i.name as string).filter((n) => n.startsWith("Lochs ("));
    await share(file.id, BO, "editor");
    // Clean, and nothing typed while it re-seeds: no copy.
    const one = await open(file.id, ADA).ready();
    await outside("Lomond");
    await until(() => one.closed !== null);
    expect(one.closed).toBe(RESEEDED);
    const two = await open(file.id, ADA).ready();
    expect(two.epoch).not.toBe(one.epoch);
    expect(two.omz().get("kept") ?? null).toBeNull();
    expect(await copies()).toEqual([]);
    // Clean again; the server copy has stopped counting while Ada types one more cell.
    const fr = fileRoomOf(file.id);
    if (fr === null) throw new Error("no room");
    const leave = fr.peer.leave.bind(fr.peer);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    fr.peer.leave = async () => {
      entered.resolve();
      await gate.promise;
      await leave();
    };
    await outside("Awe");
    await entered.promise;
    expect(fr.closed).toBe(true);
    const room = rooms(state).peek(file.id);
    if (room === null) throw new Error("no room");
    const before = room.durableSeq();
    const book = readSharedWorkbook(two.doc, await loadWorkbook(new TextEncoder().encode("lake\nLomond\n")));
    book.sheets[0]?.rows.get(1)?.set(0, { value: "Morar" });
    writeSharedWorkbook(two.doc, book);
    await until(() => room.durableSeq() > before);
    gate.resolve();
    await until(() => two.closed !== null);
    expect(two.closed).toBe(RESEEDED);
    const three = await open(file.id, ADA).ready();
    const kept = three.omz().get("kept") as { id: string; name: string } | null;
    expect(kept?.name).toBe("Lochs (Ada's copy).xlsx");
    expect(live(state).kept.get(file.id)?.id).toBe(kept?.id ?? "");
    expect((await loadWorkbook(await contentOf(ADA, kept?.id ?? ""))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("Morar");
    expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("Awe");
    three.close();
  });

  test("a store load racing a compaction reads a whole state: the same document either way", async () => {
    const store = rooms(state).store();
    const id = "compaction-race";
    await store.seed(id, "xlsx", "race.xlsx", new Uint8Array([1]), "e1");
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    for (const word of ["one ", "two ", "three ", "four "]) doc.getText("t").insert(doc.getText("t").length, word);
    const author = { person: null, api_key: null, via_agent: false };
    const seqs: number[] = [];
    for (const u of updates) seqs.push(await store.appendBatch(id, [[u, author]]));
    const text = (stored: Awaited<ReturnType<typeof store.load>>): string => {
      const back = new Y.Doc();
      if (stored.snapshot !== null) Y.applyUpdate(back, stored.snapshot[1]);
      for (const [, u] of stored.updates) Y.applyUpdate(back, u);
      return back.getText("t").toString();
    };
    // The load's read of the room's row is held once it ran; a compaction of the first two updates commits meanwhile.
    const sql = state.db().sql;
    const ran = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let armed = true;
    const unsafe = (query: string, params?: any[]): Promise<unknown> => {
      const q = sql.unsafe(query, params);
      const head = query.startsWith("WITH f") || query.startsWith("SELECT snapshot,");
      if (!armed || !head || !query.includes("snapshot_seq")) return q;
      armed = false;
      return q.then(async (rows) => {
        ran.resolve();
        await gate.promise;
        return rows;
      });
    };
    const reader = new DriveStore({ sql: { unsafe } } as never);
    try {
      const loading = reader.load(id, 10_000);
      await ran.promise;
      const upto = seqs[1] as number;
      const early = new Y.Doc();
      for (const u of updates.slice(0, 2)) Y.applyUpdate(early, u);
      await store.compact(id, upto, Y.encodeStateAsUpdate(early));
      gate.resolve();
      expect(text(await loading)).toBe("one two three four ");
      expect(text(await store.load(id, 10_000))).toBe("one two three four ");
    } finally {
      await store.forget(id);
    }
  });

  test("the server copy carries on after its room reloads: later edits still reach the file", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("tree\noak\n"));
    const file = await upload(ADA, "Trees.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const graces = new HeldGraces();
    try {
      const one = await open(file.id, ADA).ready();
      const fr = fileRoomOf(file.id);
      const room = rooms(state).peek(file.id);
      if (fr === null || room === null) throw new Error("no room");
      // A transaction that panics: the room reloads what it stored and every peer is sent away (1011).
      await expect(
        room.transact(SERVER_ORIGIN, () => {
          throw new Error("injected");
        }),
      ).rejects.toThrow();
      // The room answers reads again once it reloaded: the server copy's own read is the first.
      const read = room.read.bind(room);
      const reloaded = Promise.withResolvers<void>();
      room.read = async (signal) => {
        const out = await read(signal);
        reloaded.resolve();
        return out;
      };
      await until(() => one.closed !== null);
      expect(one.closed).toBe(1011);
      await reloaded.promise;
      Reflect.deleteProperty(room, "read");
      // The client comes back within the grace, to the same room and the same server copy, which still follows it.
      const two = await open(file.id, ADA).ready();
      expect(fileRoomOf(file.id) === fr).toBe(true);
      expect(fr.peer.active).toBe(true);
      const book = readSharedWorkbook(two.doc, seedBook);
      book.sheets[0]?.rows.get(1)?.set(0, { value: "elm" });
      writeSharedWorkbook(two.doc, book);
      await until(() => fr.dirty);
      two.close();
      await graces.started(file.id);
      await graces.endAll();
      expect(fr.closed).toBe(true);
      expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("elm");
    } finally {
      await graces.restore();
    }
  });

  test("a server copy whose write fails hands its room back: its clients reconnect to a fresh copy, which saves their edits", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("hill\nlow\n"));
    const file = await upload(ADA, "Hills.xlsx", await saveWorkbook(seedBook, "xlsx"));
    const one = await open(file.id, ADA).ready();
    const fr = fileRoomOf(file.id);
    const room = rooms(state).peek(file.id);
    if (fr === null || room === null) throw new Error("no room");
    // The copy's own writes into the room fail (its mark of a change is the first).
    const apply = room.applyRemoteAs.bind(room);
    room.applyRemoteAs = (origin, author, update, signal) =>
      origin === fr.peer.origin ? Promise.reject(new Error("injected")) : apply(origin, author, update, signal);
    try {
      const book = readSharedWorkbook(one.doc, seedBook);
      book.sheets[0]?.rows.get(1)?.set(0, { value: "high" });
      writeSharedWorkbook(one.doc, book);
      await until(() => one.closed !== null);
      expect(one.closed).toBe(1011);
      expect(fr.closed).toBe(true);
    } finally {
      Reflect.deleteProperty(room, "applyRemoteAs");
    }
    const row = await state.db().sql.unsafe<{ dirty: boolean }[]>("SELECT dirty FROM omz.drive_live_files WHERE item_id = $1", [file.id]);
    expect(row[0]?.dirty).toBe(true);
    const two = await open(file.id, ADA).ready();
    const fresh = fileRoomOf(file.id);
    expect(fresh !== null && fresh !== fr).toBe(true);
    expect(two.omz().get("dirty")).toBe(true);
    expect(readSharedWorkbook(two.doc, seedBook).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("high");
    two.close();
    await until(() => fileRoomOf(file.id) === null && fresh?.closed === true);
    expect((await loadWorkbook(await contentOf(ADA, file.id))).sheets[0]?.rows.get(1)?.get(0)?.value).toBe("high");
  });

  test("a room is bounded in size: an update past it closes the socket (4413)", async () => {
    const file = await upload(ADA, "big.pdf", "pdf");
    const store = rooms(state).store();
    store.MAX_STATE_BYTES = 64 * 1024;
    try {
      const ada = await open(file.id, ADA).ready();
      ada.doc.getText("t").insert(0, "x".repeat(200 * 1024));
      await until(() => ada.closed !== null);
      expect(ada.closed).toBe(4413);
    } finally {
      store.MAX_STATE_BYTES = 64 << 20;
    }
  });

  // Runs last: it stops this server's file rooms.
  test("stop: each socket hears its final count before its 1001; dirty rooms save three at a time, within a bound, and none is lost", async () => {
    const { loadWorkbook, saveWorkbook } = await import("ooxml-core/xlsx/load");
    const { readSharedWorkbook, writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const seedBook = await loadWorkbook(new TextEncoder().encode("n\n0\n"));
    const files: any[] = [];
    for (let n = 1; n <= 5; n += 1) files.push(await upload(ADA, `Stop ${n}.xlsx`, await saveWorkbook(seedBook, "xlsx")));
    const ids = new Set(files.map((f) => f.id as string));
    const sockets: Client[] = [];
    for (const [n, f] of files.entries()) {
      const c = await open(f.id, ADA).ready();
      const book = readSharedWorkbook(c.doc, seedBook);
      book.sheets[0]?.rows.get(1)?.set(0, { value: n + 1 });
      writeSharedWorkbook(c.doc, book);
      sockets.push(c);
    }
    await until(() => files.every((f) => fileRoomOf(f.id)?.dirty === true));
    const held = files.map((f) => fileRoomOf(f.id));
    // The engine holds every save until the stop is over.
    const replace = engine.replaceContent.bind(engine);
    const gate = Promise.withResolvers<void>();
    let inside = 0;
    let most = 0;
    engine.replaceContent = async (who, id, body, ifMatch) => {
      if (ids.has(id)) {
        inside += 1;
        most = Math.max(most, inside);
        await gate.promise;
        inside -= 1;
      }
      return replace(who, id, body, ifMatch);
    };
    const l = live(state);
    l.stopSaveWait = 0;
    try {
      await stop(state);
      // The clients hear their closes after the server let them go.
      expect(await Promise.all(sockets.map((c) => c.gone.promise))).toEqual([1001, 1001, 1001, 1001, 1001]);
      for (const c of sockets) expect(c.countAtClose).not.toBeNull();
      gate.resolve();
      await until(() => held.every((fr) => fr?.closed === true));
      expect(most).toBeLessThanOrEqual(3);
      // Each file has its edit, or its row stays marked so that its next opening saves it.
      const sql = state.db().sql;
      for (const [n, f] of files.entries()) {
        const value = (await loadWorkbook(await contentOf(ADA, f.id))).sheets[0]?.rows.get(1)?.get(0)?.value;
        const row = await sql.unsafe<{ dirty: boolean }[]>("SELECT dirty FROM omz.drive_live_files WHERE item_id = $1", [f.id]);
        expect(value === n + 1 ? row[0]?.dirty === false : row[0]?.dirty === true).toBe(true);
      }
    } finally {
      Reflect.deleteProperty(engine, "replaceContent");
      l.stopSaveWait = 5_000;
    }
  });
});
