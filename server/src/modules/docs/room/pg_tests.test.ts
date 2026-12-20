// Live page rooms end to end on PostgreSQL: sockets, acknowledgements, derives, caps, access changes, shutdown
// and catch-up. Each test makes its own database from OMZ_TEST_DATABASE_URL and returns early when it is unset.

import { expect, test } from "bun:test";
import { type Socket, createConnection } from "node:net";

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";

import {
  AppState,
  OmzError,
  type Sql,
  newId,
  parseJson,
  jsonText,
  F64,
  settings,
  websocket,
} from "../../../core/index.ts";
import { FRAGMENT, fromMarkdown, readFull, toText, writeY } from "../../../lib/docmodel/index.ts";
import { PUBLIC_URL_SETTING } from "../../identity/index.ts";
import { Caller, Level, Origin, forgetPrincipals } from "../caller.ts";
import * as catchup from "../catchup.ts";
import * as content from "../content.ts";
import { Format } from "../content.ts";
import * as grants from "../db/grants.ts";
import * as landed from "../landed.ts";
import * as live from "../live.ts";
import { personKey } from "../principals.ts";
import { DocsStore, lenient, seeded } from "./store.ts";
import { ADA, BOB, DOMAIN, Kit, authenticated, count, issue, revoke, user, withKit } from "./tests/kit.ts";
import { MAX_MESSAGE_BYTES } from "./ws.ts";

// A minimal WebSocket client (tungstenite's role): the refused status of a failed upgrade, close codes, big frames.

type WsEvent =
  | { kind: "binary"; data: Uint8Array }
  | { kind: "text" }
  | { kind: "close"; code: number | null }
  /** The connection broke without a close frame (tungstenite `Err`) */
  | { kind: "error" }
  /** The stream ended (tungstenite `None`) */
  | { kind: "end" };

class Ws {
  private buf: Buffer = Buffer.alloc(0);
  private readonly events: WsEvent[] = [];
  private wake: (() => void) | null = null;
  private fragments: Buffer[] = [];
  private fragOp = 0;
  private sawClose = false;
  private sentClose = false;
  private gone = false;

  constructor(
    private readonly sock: Socket,
    rest: Buffer,
  ) {
    sock.on("data", (chunk: Buffer) => {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
      this.parse();
    });
    const finish = (): void => {
      if (this.gone) return;
      this.gone = true;
      if (!this.sawClose) this.push({ kind: "error" });
      this.push({ kind: "end" });
    };
    sock.on("close", finish);
    sock.on("error", finish);
    sock.on("end", finish);
    if (rest.length > 0) {
      this.buf = rest;
      this.parse();
    }
  }

  private push(e: WsEvent): void {
    this.events.push(e);
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  private parse(): void {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0]! & 0x80) !== 0;
      const op = b[0]! & 0x0f;
      const masked = (b[1]! & 0x80) !== 0;
      let len = b[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        off = 10;
      }
      let mask: Buffer | null = null;
      if (masked) {
        if (b.length < off + 4) return;
        mask = b.subarray(off, off + 4);
        off += 4;
      }
      if (b.length < off + len) return;
      const payload = Buffer.from(b.subarray(off, off + len));
      if (mask !== null) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
      this.buf = b.subarray(off + len);
      this.frame(fin, op, payload);
    }
  }

  private frame(fin: boolean, op: number, payload: Buffer): void {
    if (op === 0) {
      this.fragments.push(payload);
      if (fin) {
        const whole = Buffer.concat(this.fragments);
        this.fragments = [];
        this.deliver(this.fragOp, whole);
      }
      return;
    }
    if (op === 1 || op === 2) {
      if (fin) this.deliver(op, payload);
      else {
        this.fragOp = op;
        this.fragments = [payload];
      }
      return;
    }
    if (op === 8) {
      this.sawClose = true;
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : null;
      this.push({ kind: "close", code });
      if (!this.sentClose) {
        this.sentClose = true;
        const body = payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0);
        this.sock.write(Ws.encode(8, body));
      }
      this.sock.end();
      return;
    }
    if (op === 9) this.sock.write(Ws.encode(10, payload));
  }

  private deliver(op: number, payload: Buffer): void {
    this.push(op === 2 ? { kind: "binary", data: new Uint8Array(payload) } : { kind: "text" });
  }

  /** A masked client frame. */
  static encode(op: number, payload: Uint8Array): Buffer {
    const len = payload.length;
    const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
    const out = Buffer.alloc(head + 4 + len);
    out[0] = 0x80 | op;
    if (len < 126) out[1] = 0x80 | len;
    else if (len < 65536) {
      out[1] = 0x80 | 126;
      out.writeUInt16BE(len, 2);
    } else {
      out[1] = 0x80 | 127;
      out.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.getRandomValues(new Uint8Array(4));
    out.set(mask, head);
    for (let i = 0; i < len; i++) out[head + 4 + i] = payload[i]! ^ mask[i % 4]!;
    return out;
  }

  /** Sends one binary message; false when the connection refused it. */
  send(data: Uint8Array): Promise<boolean> {
    if (this.gone || this.sentClose) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.sock.write(Ws.encode(2, data), (err) => resolve(err == null));
    });
  }

  /** The next event, or null when `deadline` (performance.now() ms) passes first. */
  async next(deadline: number): Promise<WsEvent | null> {
    for (;;) {
      const e = this.events.shift();
      if (e !== undefined) return e;
      if (this.gone) return { kind: "end" };
      const left = deadline - performance.now();
      if (left <= 0) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        timer = setTimeout(resolve, left);
      });
      clearTimeout(timer);
      this.wake = null;
    }
  }

  drop(): void {
    this.gone = true;
    this.sock.destroy();
  }
}

/** A refused upgrade: its HTTP status (null when the connection itself failed). */
interface Refused {
  status: number | null;
}

async function openWs(port: number, path: string, headers: [string, string][]): Promise<Ws | Refused> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let head = Buffer.alloc(0);
    let done = false;
    const fail = (): void => {
      if (done) return;
      done = true;
      resolve({ status: null });
    };
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1 || done) return;
      done = true;
      sock.off("data", onData);
      sock.off("error", fail);
      sock.off("close", fail);
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head.subarray(0, end).toString("latin1"))?.[1] ?? "0");
      if (status !== 101) {
        sock.destroy();
        resolve({ status });
        return;
      }
      resolve(new Ws(sock, head.subarray(end + 4)));
    };
    sock.on("data", onData);
    sock.on("error", fail);
    sock.on("close", fail);
    sock.on("connect", () => {
      const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${key}`,
        ...headers.map(([k, v]) => `${k}: ${v}`),
      ];
      sock.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
  });
}

function isRefused(x: Ws | Refused): x is Refused {
  return !(x instanceof Ws);
}

function refusedStatus(x: Ws | Refused): number | null {
  return isRefused(x) ? x.status : null;
}

class Server {
  private constructor(
    readonly state: AppState,
    readonly port: number,
    private readonly server: ReturnType<typeof Bun.serve>,
  ) {}

  static async start(kit: Kit): Promise<Server> {
    const state = await kit.state();
    const app = authenticated(state);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => app.fetch(req, srv),
      websocket,
    });
    return new Server(state, server.port!, server);
  }

  path(page: string, ack: boolean): string {
    return `/api/v1/docs/pages/${page}/live${ack ? "?ack=1" : ""}`;
  }

  async connect(page: string, token: string, ack: boolean): Promise<Ws> {
    const ws = await this.tryConnect(page, [["authorization", `Bearer ${token}`]], ack);
    if (isRefused(ws)) throw new Error(`refused: ${ws.status}`);
    return ws;
  }

  tryConnect(page: string, headers: [string, string][], ack: boolean): Promise<Ws | Refused> {
    return openWs(this.port, this.path(page, ack), headers);
  }

  async stop(): Promise<void> {
    await live.stop(this.state);
    void this.server.stop(true);
  }
}

// y-protocol messages (yrs `Message`)

type Message =
  | { kind: "sync"; sub: 0 | 1 | 2; data: Uint8Array }
  | { kind: "awareness"; clients: [number, number, string][] }
  | { kind: "auth"; reason: string | null }
  | { kind: "awarenessQuery" }
  | { kind: "custom"; tag: number; payload: Uint8Array };

function messages(bytes: Uint8Array): Message[] {
  const dec = decoding.createDecoder(bytes);
  const out: Message[] = [];
  while (decoding.hasContent(dec)) {
    try {
      const tag = decoding.readVarUint(dec);
      if (tag === 0) {
        const sub = decoding.readVarUint(dec);
        const data = decoding.readVarUint8Array(dec);
        if (sub > 2) break;
        out.push({ kind: "sync", sub: sub as 0 | 1 | 2, data });
      } else if (tag === 1) {
        const inner = decoding.createDecoder(decoding.readVarUint8Array(dec));
        const n = decoding.readVarUint(inner);
        const clients: [number, number, string][] = [];
        for (let i = 0; i < n; i++) {
          const client = decoding.readVarUint(inner);
          const clock = decoding.readVarUint(inner);
          clients.push([client, clock, decoding.readVarString(inner)]);
        }
        out.push({ kind: "awareness", clients });
      } else if (tag === 2) {
        const denied = decoding.readVarUint(dec) === 0;
        out.push({ kind: "auth", reason: denied ? decoding.readVarString(dec) : null });
      } else if (tag === 3) {
        out.push({ kind: "awarenessQuery" });
      } else {
        out.push({ kind: "custom", tag, payload: decoding.readVarUint8Array(dec) });
      }
    } catch {
      break;
    }
  }
  return out;
}

function syncMsg(sub: number, data: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  encoding.writeVarUint(enc, sub);
  encoding.writeVarUint8Array(enc, data);
  return encoding.toUint8Array(enc);
}

function markdownUpdate(md: string): Uint8Array {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment(FRAGMENT);
  doc.transact(() => {
    writeY(frag, fromMarkdown(md));
  });
  return Y.encodeStateAsUpdate(doc);
}

function updateMsg(update: Uint8Array): Uint8Array {
  return syncMsg(2, update);
}

function textOf(doc: Y.Doc): string {
  if (!doc.share.has(FRAGMENT)) return "";
  return toText(readFull(doc.getXmlFragment(FRAGMENT)).doc);
}

function countOf(m: Message): number | null {
  if (m.kind !== "custom" || m.tag !== 102) return null;
  try {
    return decoding.readVarUint(decoding.createDecoder(m.payload));
  } catch {
    return null;
  }
}

function applySync(doc: Y.Doc, m: Message): void {
  if (m.kind === "sync" && (m.sub === 1 || m.sub === 2)) Y.applyUpdate(doc, m.data);
}

/** Reads frames until `want` holds for a message (or the socket closes / `wait` passes); applies sync content to `doc`. */
async function readUntil(ws: Ws, doc: Y.Doc, wait: number, want: (m: Message) => boolean): Promise<Message | null> {
  const deadline = performance.now() + wait;
  for (;;) {
    const frame = await ws.next(deadline);
    if (frame === null || frame.kind === "error" || frame.kind === "end" || frame.kind === "close") return null;
    if (frame.kind !== "binary") continue;
    for (const m of messages(frame.data)) {
      applySync(doc, m);
      if (want(m)) return m;
    }
  }
}

/** Waits for the close frame and answers its code. */
async function closeCode(ws: Ws, wait: number): Promise<number | null> {
  const deadline = performance.now() + wait;
  for (;;) {
    const e = await ws.next(deadline);
    if (e === null) return null;
    if (e.kind === "close") return e.code ?? 1005;
    if (e.kind === "end") return 1005;
    if (e.kind === "error") return 1006;
  }
}

const WAIT = 10_000; // ms

/** A test socket: its document, the custom tags heard, the last count ack and the close code. */
class Client {
  readonly doc = new Y.Doc();
  readonly tags = new Set<number>();
  count: number | null = null;
  readonly presence: string[] = [];
  readonly presenceIds: number[] = [];
  closed: number | null = null;

  constructor(readonly ws: Ws) {}

  async send(update: Uint8Array): Promise<void> {
    Y.applyUpdate(this.doc, update);
    expect(await this.ws.send(updateMsg(update))).toBe(true);
  }

  /** Asks for the room's whole document (sync step 1 with this socket's state vector). */
  async sync(): Promise<void> {
    expect(await this.ws.send(syncMsg(0, Y.encodeStateVector(this.doc)))).toBe(true);
  }

  /** Reads until `want` holds (true) or the socket closes / `wait` passes (false). */
  async pump(wait: number, want: (c: Client) => boolean): Promise<boolean> {
    const deadline = performance.now() + wait;
    while (!want(this)) {
      if (this.closed !== null) return false;
      const next = await this.ws.next(deadline);
      if (next === null) return false;
      if (next.kind === "binary") this.heard(next.data);
      else if (next.kind === "close") this.closed = next.code ?? 1005;
      else if (next.kind === "error" || next.kind === "end") this.closed = this.closed ?? 1006;
    }
    return true;
  }

  heard(bytes: Uint8Array): void {
    for (const m of messages(bytes)) {
      if (m.kind === "sync" && (m.sub === 1 || m.sub === 2)) {
        Y.applyUpdate(this.doc, m.data);
      } else if (m.kind === "custom") {
        this.tags.add(m.tag);
        const n = countOf(m);
        if (n !== null) this.count = n;
      } else if (m.kind === "awareness") {
        this.presenceIds.push(...m.clients.map((c) => c[0]));
        this.presence.push(...presenceOf(m));
      }
    }
  }

  async closeCode(wait: number): Promise<number | null> {
    await this.pump(wait, (c) => c.closed !== null);
    return this.closed;
  }

  text(): string {
    return textOf(this.doc);
  }
}

test("two sockets converge and acks follow the store", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const [ada, bob] = [issue(user(ADA)), issue(user(BOB))];
    const a = new Client(await server.connect(kit.page, ada, true));
    const b = new Client(await server.connect(kit.page, bob, false));
    // an ack=1 socket starts at count 0
    expect(await a.pump(WAIT, (c) => c.count === 0)).toBe(true);
    await a.send(markdownUpdate("# Plan\n\nhello from ada"));
    // count 1 (102) and durable (100)
    expect(await a.pump(WAIT, (c) => c.count === 1 && c.tags.has(100))).toBe(true);
    const stored = await count(
      kit.pool,
      "SELECT count(*) FROM omz.docs_page_updates WHERE page_id = $1 AND person_id = $2",
      [kit.page, ADA],
    );
    expect(stored).toBe(1); // the count ack follows the store
    expect(await b.pump(WAIT, (c) => c.text().includes("hello from ada"))).toBe(true);
    await b.send(markdownUpdate("from bob"));
    expect(await a.pump(WAIT, (c) => c.text().includes("from bob"))).toBe(true);
    expect(await b.pump(WAIT, (c) => c.text().includes("from bob"))).toBe(true);
    expect(a.text()).toBe(b.text());
    // a socket without ack=1 hears no acks
    expect([...b.tags]).toEqual([]);
    await server.stop();
  });
}, 120_000);

test("derive fills content text and outline", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const a = await server.connect(kit.page, issue(user(ADA)), true);
    const da = new Y.Doc();
    expect(
      await a.send(updateMsg(markdownUpdate("# Launch plan\n\nship the rooms, see [the spec](https://example.org/spec)"))),
    ).toBe(true);
    expect(await readUntil(a, da, WAIT, (m) => countOf(m) === 1)).not.toBeNull();
    let row: { content_json: unknown; content_text: string; outline: { text: unknown; level: unknown }[] } | null =
      null;
    for (let i = 0; i < 100; i++) {
      const got = (
        (await kit.pool.unsafe(
          "SELECT content_json, content_text, outline, content_rev FROM omz.docs_pages WHERE id = $1",
          [kit.page],
        )) as unknown as {
          content_json: unknown;
          content_text: string;
          outline: { text: unknown; level: unknown }[];
          content_rev: number;
        }[]
      )[0]!;
      if (Number(got.content_rev) > 0) {
        row = got;
        break;
      }
      await Bun.sleep(100);
    }
    expect(row).not.toBeNull(); // derived within 10 s
    const { content_json: json, content_text: text, outline } = row!;
    expect(text).toContain("ship the rooms");
    expect(JSON.stringify(json)).toContain("ship the rooms");
    expect(outline[0]!.text).toBe("Launch plan");
    expect(outline[0]!.level).toBe(1);
    const links = (
      (await kit.pool.unsafe("SELECT target FROM omz.docs_page_links WHERE from_page = $1", [
        kit.page,
      ])) as unknown as { target: string }[]
    ).map((r) => r.target);
    expect(links).toEqual(["url:https://example.org/spec"]);
    await server.stop();
  });
}, 120_000);

/** Under the 8 MiB message limit: four of these fill a page to 30.5 MiB. */
const CHUNK = 8_000_000;

function bigText(doc: Y.Doc, n: number): Uint8Array {
  const before = Y.encodeStateVector(doc);
  const t = doc.getText("qa_big");
  t.insert(t.length, "x".repeat(n));
  return Y.encodeStateAsUpdate(doc, before);
}

test("the page full signal and close", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const a = new Client(await server.connect(kit.page, issue(user(ADA)), true));
    const mine = new Y.Doc();
    for (let n = 1; n <= 4; n++) {
      await a.send(bigText(mine, CHUNK));
      expect(await a.pump(60_000, (c) => c.count === n)).toBe(true); // chunk n acknowledged
      expect(a.tags.has(103)).toBe(n === 4); // near full (103) only past 75%
    }
    await a.send(bigText(mine, 3_000_000));
    expect(await a.closeCode(60_000)).toBe(4413);
    expect(a.count).toBe(4); // the refused update is never acknowledged
    await server.stop();
  });
}, 600_000);

function awareness(client: number, json: string): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, 1);
  encoding.writeVarUint(inner, client);
  encoding.writeVarUint(inner, 1);
  encoding.writeVarString(inner, json);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 1);
  encoding.writeVarUint8Array(enc, encoding.toUint8Array(inner));
  return encoding.toUint8Array(enc);
}

function presenceOf(m: Message): string[] {
  if (m.kind !== "awareness") return [];
  return m.clients.map((c) => c[2]);
}

test("awareness cannot spoof another person", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const a = new Client(await server.connect(kit.page, issue(user(ADA)), false));
    const b = new Client(await server.connect(kit.page, issue(user(BOB)), false));
    const spoof = `{"user":{"id":"${BOB}","name":"Bob"}}`;
    expect(await a.ws.send(awareness(77, spoof))).toBe(true);
    const own = `{"user":{"id":"${ADA}","name":"Ada"},"agent":{"id":"x"}}`;
    expect(await a.ws.send(awareness(78, own))).toBe(true);
    expect(await b.pump(WAIT, (c) => c.presence.some((s) => s.includes(ADA)))).toBe(true);
    expect(b.presence.every((s) => !s.includes(BOB))).toBe(true);
    expect(b.presence.every((s) => !s.includes("agent"))).toBe(true);
    expect(await a.pump(200, (c) => c.closed !== null)).toBe(false);
    await server.stop();
  });
}, 120_000);

test("caps close with their codes", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const ada = issue(user(ADA));
    const held: Ws[] = [];
    for (let i = 0; i < live.MAX_SOCKETS_PER_PERSON_PAGE; i++) {
      held.push(await server.connect(kit.page, ada, false));
    }
    const over = await server.tryConnect(kit.page, [["authorization", `Bearer ${ada}`]], false);
    expect(refusedStatus(over)).toBe(429);
    const one = held.pop()!;
    const huge = new Uint8Array(MAX_MESSAGE_BYTES + 1024);
    await one.send(huge);
    expect([1009, 1006]).toContain((await closeCode(one, WAIT)) ?? 0);
    const bad = held.pop()!;
    expect(await bad.send(new Uint8Array([0, 7, 0]))).toBe(true);
    expect(await closeCode(bad, WAIT)).toBe(1007);
    const unknown = await server.tryConnect(newId(), [["authorization", `Bearer ${ada}`]], false);
    expect(refusedStatus(unknown)).toBe(404);
    for (const ws of held) ws.drop();
    await server.stop();
  });
}, 120_000);

test("sockets close soon after access is removed", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    live.live(server.state).setSweepEvery(200);
    const [ada, bob] = [issue(user(ADA)), issue(user(BOB))];
    const a = await server.connect(kit.page, ada, false);
    const b = await server.connect(kit.page, bob, false);
    await grants.replace(kit.pool, kit.acl, [[personKey(ADA), Level.Edit]], null);
    const began = performance.now();
    expect(await closeCode(b, 30_000)).toBe(4403);
    expect(performance.now() - began).toBeLessThan(30_000);
    await grants.replace(kit.pool, kit.acl, [[personKey(ADA), Level.View]], null);
    expect(await closeCode(a, 30_000)).toBe(4409);
    const again = await server.connect(kit.page, ada, false);
    revoke(ada);
    expect(await closeCode(again, 30_000)).toBe(4401);
    await server.stop();
  });
}, 180_000);

test("cookie sockets need our origin and bearer needs none", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const ada = issue(user(ADA));
    const cookie: [string, string] = ["cookie", `omz_session=${ada}`];
    const noOrigin = await server.tryConnect(kit.page, [cookie], false);
    expect(refusedStatus(noOrigin)).toBe(403);
    const evil = await server.tryConnect(kit.page, [cookie, ["origin", "https://evil.example"]], false);
    expect(refusedStatus(evil)).toBe(403);
    const ours = await server.tryConnect(kit.page, [cookie, ["origin", `https://${DOMAIN}`]], false);
    expect(isRefused(ours)).toBe(false);
    await settings.set(kit.pool, PUBLIC_URL_SETTING, "https://wiki.example.net");
    const moved = await server.tryConnect(kit.page, [cookie, ["origin", "https://wiki.example.net"]], false);
    expect(isRefused(moved)).toBe(false); // the stored public URL is read live
    const bearer = await server.tryConnect(kit.page, [["authorization", `Bearer ${ada}`]], false);
    expect(isRefused(bearer)).toBe(false);
    const anonymous = await server.tryConnect(kit.page, [["origin", `https://${DOMAIN}`]], false);
    expect(isRefused(anonymous)).toBe(true);
    await server.stop();
  });
}, 120_000);

test("stop flushes rooms and a restart keeps every acked update", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const ada = issue(user(ADA));
    const a = new Client(await server.connect(kit.page, ada, true));
    const mine = new Y.Doc();
    for (let n = 1; n <= 5; n++) {
      await a.send(bigText(mine, 10));
      expect(await a.pump(WAIT, (c) => c.count === n)).toBe(true);
    }
    const late: Uint8Array[] = [];
    for (let i = 0; i < 20; i++) late.push(bigText(mine, 1));
    for (const u of late) await a.send(u);
    const stopping = server.stop();
    const code = await a.closeCode(20_000);
    await stopping;
    expect(code).toBe(1001);
    const acked = a.count!;
    expect(acked).toBeGreaterThanOrEqual(5);
    const again = await Server.start(kit);
    const c = new Client(await again.connect(kit.page, ada, false));
    await c.sync();
    const want = 5 * 10 + (acked - 5);
    const len = (cl: Client): number => (cl.doc.share.has("qa_big") ? cl.doc.getText("qa_big").toString().length : 0);
    // every acked update is kept
    expect(await c.pump(WAIT, (cl) => len(cl) >= want)).toBe(true);
    await again.stop();
  });
}, 120_000);

async function addPage(kit: Kit, title: string): Promise<string> {
  const rows = (await kit.pool.unsafe(
    `INSERT INTO omz.docs_pages (space_id, position, acl_id, title)
         SELECT space_id, $2, acl_id, $2 FROM omz.docs_pages WHERE id = $1 RETURNING id`,
    [kit.page, title],
  )) as unknown as { id: string }[];
  return rows[0]!.id;
}

async function storeRow(kit: Kit, page: string, update: Uint8Array): Promise<void> {
  await kit.pool.unsafe('INSERT INTO omz.docs_page_updates (page_id, "update") VALUES ($1, $2)', [page, update]);
}

async function derivedText(kit: Kit, page: string): Promise<string> {
  const rows = (await kit.pool.unsafe("SELECT content_text FROM omz.docs_pages WHERE id = $1", [
    page,
  ])) as unknown as { content_text: string }[];
  return rows[0]!.content_text;
}

/** `Caught { .., ..Caught::default() }`. */
function caught(c: Partial<catchup.Caught>): Record<string, number> {
  return { derived: 0, unchanged: 0, failed: 0, skipped: 0, ...c };
}

function plain(c: catchup.Caught): Record<string, number> {
  return { derived: c.derived, unchanged: c.unchanged, failed: c.failed, skipped: c.skipped };
}

/** `Update::EMPTY_V1`: no blocks, no deletions. */
const EMPTY_V1 = new Uint8Array([0, 0]);

test("catch up derives what fell behind at boot and at stop", async () => {
  await withKit(async (kit) => {
    const state = await kit.state();
    const second = await addPage(kit, "b");
    const quiet = await addPage(kit, "c");
    const broken = await addPage(kit, "d");
    await storeRow(kit, kit.page, markdownUpdate("first page words"));
    await storeRow(kit, second, markdownUpdate("second page words"));
    await storeRow(kit, broken, new Uint8Array([0xff, 0xff, 0xff]));
    const held = await kit.pool.reserve();
    await held.unsafe("BEGIN");
    await held.unsafe("SELECT 1 FROM omz.docs_pages WHERE id = $1 FOR UPDATE", [second]);
    const swept = await catchup.sweep(state);
    expect(plain(swept)).toEqual(caught({ derived: 2, failed: 1 }));
    await held.unsafe("ROLLBACK");
    held.release();
    expect(await derivedText(kit, second)).toBe("");
    expect(plain(await catchup.sweep(state))).toEqual(caught({ derived: 1 }));
    // an unreadable row does not stall the sweep
    expect(await derivedText(kit, broken)).toBe("");
    expect(await derivedText(kit, kit.page)).toContain("first page words");
    expect(await derivedText(kit, second)).toContain("second page words");
    expect(await derivedText(kit, quiet)).toBe("");
    expect(plain(await catchup.sweep(state))).toEqual(caught({}));
    expect(live.rooms(state).evictNow(second)).toBe(true);
    await storeRow(kit, second, EMPTY_V1);
    expect(plain(await catchup.sweep(state))).toEqual(caught({ unchanged: 1 }));
    // an unchanged derive still moves the page past its rows
    expect(plain(await catchup.sweep(state))).toEqual(caught({}));
    const loaded = live
      .rooms(state)
      .all()
      .map((r) => r.id);
    expect(loaded).toContain(kit.page);
    await storeRow(kit, kit.page, markdownUpdate("more words"));
    const none = await catchup.drain(state, 0);
    expect(plain(none)).toEqual(caught({ skipped: 1 }));
    const drained = await catchup.drain(state, 5_000);
    expect(drained.failed + drained.skipped).toBe(0);
    expect(drained.derived + drained.unchanged).toBe(1);
    await storeRow(kit, kit.page, markdownUpdate("words after"));
    await state.db().close();
    const unreachable = await catchup.drain(state, 5_000);
    expect(unreachable.skipped).toBeGreaterThan(0);
    expect(unreachable.derived + unreachable.unchanged + unreachable.failed).toBe(0);
    await live.stop(state);
  });
}, 120_000);

async function fails(p: Promise<unknown>): Promise<boolean> {
  try {
    await p;
    return false;
  } catch {
    return true;
  }
}

test("server writes reach open editors and derive before the answer", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const a = new Client(await server.connect(kit.page, issue(user(BOB)), true));
    await a.sync();
    const agent = await Caller.resolve(server.state, user(ADA), Origin.Agent);
    const doc = content.parse(Format.Markdown, "# Plan\n\nserver words");
    const wrote = await content.writeDoc(server.state, agent, kit.page, doc);
    expect({ content_rev: wrote.content_rev, stored: wrote.stored }).toEqual({ content_rev: 1, stored: true });
    expect(await content.storedRev(server.state, kit.page)).toBe(1);
    expect(await fails(content.storedRev(server.state, newId()))).toBe(true);
    expect(await derivedText(kit, kit.page)).toContain("server words");
    expect(
      await a.pump(WAIT, (c) => c.text().includes("server words") && c.presence.some((p) => p.includes("Agent"))),
    ).toBe(true);
    const direct = await Caller.resolve(server.state, user(BOB), Origin.Direct);
    const again = content.parse(Format.Markdown, "# Plan\n\nserver words\n\nbob adds");
    const presenceBefore = a.presence.length;
    const second = await content.writeDoc(server.state, direct, kit.page, again);
    expect(second.content_rev).toBe(2);
    expect(await a.pump(WAIT, (c) => c.text().includes("bob adds"))).toBe(true);
    // agent presence takes a fresh 32-bit client id
    expect(a.presenceIds.every((id) => id !== 1 && id <= 0xffff_ffff)).toBe(true);
    await grants.replace(kit.pool, kit.acl, [[personKey(ADA), Level.View]], null);
    const viewer = await Caller.resolveFresh(server.state, user(ADA), Origin.Direct);
    const refused = content.parse(Format.Markdown, "viewer words");
    expect(await fails(content.writeDoc(server.state, viewer, kit.page, refused))).toBe(true);
    expect(await derivedText(kit, kit.page)).not.toContain("viewer words");
    await landed.audit(server.state, agent, kit.page, "docs.page.content", 3);
    const logged = (
      (await kit.pool.unsafe("SELECT data FROM omz.audit_log WHERE action = 'docs.page.content' AND target = $1", [
        `page:${kit.page}`,
      ])) as unknown as { data: Record<string, unknown> }[]
    )[0]!.data;
    expect(logged.counts).toBe(3);
    expect(logged.via_agent).toBe(true);
    // a direct writer does not show as an agent
    expect(a.presence.slice(presenceBefore).some((p) => p.includes("Agent"))).toBe(false);
    await server.stop();
  });
}, 120_000);

test("a write answered before its store derives once stored", async () => {
  await withKit(async (kit) => {
    const state = await kit.state();
    const writer = await Caller.resolve(state, user(ADA), Origin.Direct);
    expect(await content.storedRev(state, kit.page)).toBe(0);
    const held = await kit.pool.reserve();
    await held.unsafe("BEGIN");
    await held.unsafe("LOCK TABLE omz.docs_page_updates IN EXCLUSIVE MODE");
    const doc = content.parse(Format.Markdown, "late words");
    const wrote = await content.writeDoc(state, writer, kit.page, doc);
    expect({ content_rev: wrote.content_rev, stored: wrote.stored }).toEqual({ content_rev: null, stored: false });
    expect(wrote.status()).toBe(202);
    await held.unsafe("ROLLBACK");
    held.release();
    let rev = 0;
    for (let i = 0; i < 100; i++) {
      rev = await content.storedRev(state, kit.page);
      if (rev > 0) break;
      await Bun.sleep(100);
    }
    expect(rev).toBe(1); // the completion derives the write once it is stored
    expect(await derivedText(kit, kit.page)).toContain("late words");
    await live.stop(state);
  });
}, 120_000);

test("access changes close sockets at once", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const [ada, bob] = [issue(user(ADA)), issue(user(BOB))];
    const a = new Client(await server.connect(kit.page, ada, false));
    const b = new Client(await server.connect(kit.page, bob, false));
    await a.sync();
    await b.sync();
    await grants.replace(kit.pool, kit.acl, [[personKey(ADA), Level.Edit]], null);
    await live.recheck(server.state, [newId()]);
    expect(await b.closeCode(300)).toBeNull();
    const began = performance.now();
    expect(await live.accessChanged(server.state, [kit.page])).toBe(false);
    expect(await b.closeCode(5_000)).toBe(4403);
    await grants.replace(kit.pool, kit.acl, [[personKey(ADA), Level.View]], null);
    forgetPrincipals(server.state);
    await live.recheckPeople(server.state, [BOB]);
    expect(await a.closeCode(300)).toBeNull();
    await live.recheckPeople(server.state, [ADA]);
    expect(await a.closeCode(5_000)).toBe(4409);
    expect(performance.now() - began).toBeLessThan(live.SWEEP_EVERY);
    const rooms = live.rooms(server.state);
    let evicted = false;
    for (let i = 0; i < 50; i++) {
      evicted = rooms.evictNow(kit.page);
      if (evicted) break;
      await Bun.sleep(100);
    }
    expect(evicted).toBe(true); // closed sockets leave the room
    await server.stop();
  });
}, 120_000);

// Port additions: the store's load as the room opener drops it, and content_json numbers as the seed reads them.

/** Statements of this database waiting on a lock, polled until there are `want` (at most 5 s); the last count. */
async function lockWaits(pool: Sql, want: number): Promise<number> {
  let n = -1;
  for (let i = 0; i < 100; i++) {
    n = await count(
      pool,
      "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      [],
    );
    if (n === want) break;
    await Bun.sleep(50);
  }
  return n;
}

test("a dropped load cancels its statement at once and a later load seeds", async () => {
  await withKit(async (kit) => {
    const store = new DocsStore(kit.db);
    const blocker = await kit.pool.reserve();
    try {
      // an uncommitted state row: the load sees none and its seed waits on this row's lock
      await blocker.unsafe("BEGIN");
      await blocker.unsafe("INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2)", [
        kit.page,
        Y.encodeStateAsUpdate(new Y.Doc()),
      ]);
      const caller = new AbortController();
      const load = store.load(kit.page, 30_000, caller.signal);
      expect(await lockWaits(kit.pool, 1), "the seed waits on the row").toBe(1);
      const began = performance.now();
      caller.abort();
      const out = await load.then(
        () => null,
        (e: unknown) => e,
      );
      expect(performance.now() - began, "long before its own deadline").toBeLessThan(5_000);
      expect(out instanceof OmzError ? out.body().error.code : out).toBe("db_busy");
      expect(await lockWaits(kit.pool, 0), "the statement was cancelled on the server").toBe(0);
      for (let i = 0; i < 20; i++) {
        // the load's connection is back in the pool: no cancel request may reach its next users
        await kit.db.sql.unsafe("SELECT pg_sleep(0.01)");
      }
      const already = new AbortController();
      already.abort();
      const none = await store.load(kit.page, 30_000, already.signal).then(
        () => null,
        (e: unknown) => e,
      );
      expect(none instanceof OmzError ? none.body().error.code : none, "an aborted opener reads nothing").toBe(
        "db_busy",
      );
    } finally {
      await blocker.unsafe("ROLLBACK");
      blocker.release();
    }
    const loaded = await store.load(kit.page, 30_000);
    expect(loaded.snapshot?.[0]).toBe(0);
    expect(loaded.updates).toEqual([]);
  });
}, 60_000);

test("a load past its own deadline answers db_busy", async () => {
  await withKit(async (kit) => {
    const store = new DocsStore(kit.db);
    const blocker = await kit.pool.reserve();
    try {
      await blocker.unsafe("BEGIN");
      await blocker.unsafe("INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2)", [
        kit.page,
        Y.encodeStateAsUpdate(new Y.Doc()),
      ]);
      const out = await store.load(kit.page, 300).then(
        () => null,
        (e: unknown) => e,
      );
      expect(out instanceof OmzError ? out.body().error.code : out).toBe("db_busy");
      expect(await lockWaits(kit.pool, 0)).toBe(0);
    } finally {
      await blocker.unsafe("ROLLBACK");
      blocker.release();
    }
  });
}, 60_000);

test("an access change during a room load leaves no writable socket", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    // No sweep may be what closes the socket.
    live.live(server.state).setSweepEvery(3_600_000);
    const blocker = await kit.pool.reserve();
    let bob: Promise<Ws> | null = null;
    let ada: Promise<Ws> | null = null;
    try {
      // An uncommitted state row: the room's load sees none and its seed waits on this row's lock.
      await blocker.unsafe("BEGIN");
      await blocker.unsafe("INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2)", [
        kit.page,
        Y.encodeStateAsUpdate(new Y.Doc()),
      ]);
      bob = server.connect(kit.page, issue(user(BOB)), true);
      expect(await lockWaits(kit.pool, 1), "Bob's open passed its access check and waits on the load").toBe(1);
      ada = server.connect(kit.page, issue(user(ADA)), true);
      await grants.replace(kit.pool, kit.acl, [[personKey(ADA), Level.Edit], [personKey(BOB), Level.View]], null);
      expect(await live.accessChanged(server.state, [kit.page])).toBe(false);
    } finally {
      await blocker.unsafe("ROLLBACK");
      blocker.release();
    }
    const b = new Client(await bob!);
    expect(await b.closeCode(WAIT), "Bob was moved to view while his socket opened").toBe(4409);
    const a = new Client(await ada!);
    const open = live.live(server.state).peersWhere((id) => id === kit.page);
    expect(open.map(([, p]) => [p.who, p.writable.value]), "no socket of Bob's is left, Ada's still writes").toEqual([
      [ADA, true],
    ]);
    await a.sync();
    const reply = await readUntil(a.ws, a.doc, WAIT, (m) => m.kind === "sync" && m.sub === 1);
    expect(reply, "Ada's socket is served").not.toBeNull();
    await server.stop();
  });
});

test("trashing a page closes its sockets 4404 and purging it closes its room", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    // No sweep may be what closes the socket.
    live.live(server.state).setSweepEvery(3_600_000);
    await grants.replace(kit.pool, kit.acl, [[personKey(ADA), Level.Admin], [personKey(BOB), Level.Edit]], null);
    const ada = issue(user(ADA));
    const b = new Client(await server.connect(kit.page, issue(user(BOB)), true));
    expect(await b.pump(WAIT, (c) => c.count === 0)).toBe(true);
    const call = (method: string, path: string): Promise<Response> =>
      fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { authorization: `Bearer ${ada}` } });
    expect((await call("DELETE", `/api/v1/docs/pages/${kit.page}`)).status).toBe(200);
    expect(await b.closeCode(WAIT), "the trashed page's socket closes as deleted").toBe(4404);
    const rooms = live.rooms(server.state);
    expect(rooms.peek(kit.page), "a trashed page's room stays: a restore opens what it stored").not.toBeNull();
    expect((await call("DELETE", `/api/v1/docs/pages/${kit.page}/forever`)).status).toBe(204);
    expect(rooms.peek(kit.page), "the purged page's room is closed").toBeNull();
    await server.stop();
  });
});

test("a page deleted while its room stores an update closes its sockets 4404 and its writer stops", async () => {
  await withKit(async (kit) => {
    const server = await Server.start(kit);
    const rooms = live.rooms(server.state);
    const store = rooms.store();
    const append = store.appendBatch.bind(store);
    let appends = 0;
    store.appendBatch = (id, rows) => {
      appends += 1;
      return append(id, rows);
    };
    const a = new Client(await server.connect(kit.page, issue(user(ADA)), true));
    expect(await a.pump(WAIT, (c) => c.count === 0)).toBe(true);
    const blocker = await kit.pool.reserve();
    let committed = false;
    try {
      // The page's row deleted in an open transaction: the store's insert waits on it, then breaks its foreign key.
      await blocker.unsafe("BEGIN");
      await blocker.unsafe("DELETE FROM omz.docs_pages WHERE id = $1", [kit.page]);
      await a.send(markdownUpdate("typed as the page goes"));
      expect(await lockWaits(kit.pool, 1), "the store waits on the deleted row").toBe(1);
      await blocker.unsafe("COMMIT");
      committed = true;
    } finally {
      if (!committed) await blocker.unsafe("ROLLBACK");
      blocker.release();
    }
    expect(await a.closeCode(WAIT), "the socket hears the page is gone").toBe(4404);
    expect(a.count, "the update of the deleted page was never acknowledged").toBe(0);
    expect(rooms.peek(kit.page), "its room closed").toBeNull();
    expect(appends, "the store was not asked again").toBe(1);
    await server.stop();
  });
});

test("stored content with whole-number floats seeds the page it describes", async () => {
  await withKit(async (kit) => {
    const text =
      '{"type":"doc","content":[{"type":"columns","attrs":{"blockId":"blk-cols1"},"content":[' +
      '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph",' +
      '"attrs":{"blockId":"blk-c1","indent":1.0},' +
      '"content":[{"type":"text","text":"left"}]}]},' +
      '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","attrs":{"blockId":"blk-c2"},' +
      '"content":[{"type":"text","text":"right"}]}]}]}]}';
    await kit.pool.unsafe("UPDATE omz.docs_pages SET content_json = $1::text::jsonb WHERE id = $2", [text, kit.page]);
    type Columns = { content: { content: { attrs: { width: unknown } }[] }[] };
    const stored = (await kit.pool.unsafe("SELECT content_json FROM omz.docs_pages WHERE id = $1", [
      kit.page,
    ])) as unknown as { content_json: Columns }[];
    const width = stored[0]?.content_json.content[0]?.content[0]?.attrs.width;
    expect(width, "core reads the stored 50.0 as a float").toEqual(new F64(50));
    const loaded = await new DocsStore(kit.db).load(kit.page, 30_000);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, loaded.snapshot![1]);
    const read = readFull(doc.getXmlFragment(FRAGMENT)).doc;
    // what the Rust seed of this content read (the reference program of compat.test.ts: `write_y` stores Float(50.0) and Float(1.0))
    const rust =
      '{"content":[{"attrs":{"blockId":"blk-cols1"},"content":[{"attrs":{"width":50},"content":[{"attrs":' +
      '{"blockId":"blk-c1","indent":1,"textAlign":null},"content":[{"text":"left","type":"text"}],' +
      '"type":"paragraph"}],"type":"column"},{"attrs":{"width":50},"content":[{"attrs":{"blockId":"blk-c2",' +
      '"indent":0,"textAlign":null},"content":[{"text":"right","type":"text"}],"type":"paragraph"}],' +
      '"type":"column"}],"type":"columns"}],"type":"doc"}';
    expect(jsonText(read.toJson())).toBe(rust);
    expect(jsonText(seeded(lenient(parseJson(text)))[1].toJson())).toBe(rust);
    const columns = doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
    expect((columns.get(0) as Y.XmlElement).getAttribute("width") as unknown).toBe(50);
    const para = (columns.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    expect(para.getAttribute("indent") as unknown, "an integer attr stored as 1.0").toBe(1);
  });
}, 60_000);

/** What a page seeded from stored content `text` reads as. */
function seedRead(text: string): string {
  return jsonText(seeded(lenient(parseJson(text)))[1].toJson());
}

test("stored content reads as serde reads a Node: defaults, nulls, sequences and unknown keys", () => {
  // each case and its read checked against the Rust seed (the reference program of compat.test.ts)
  expect(
    seedRead(
      '{"type":"doc","extra":1,"content":[{"type":"paragraph","text":null,"attrs":{"blockId":"blk-lena1"},' +
        '"content":[{"type":"text","text":"a","marks":[{"type":"bold","x":2}]}]}]}',
    ),
    "unknown keys are ignored, a null text is none",
  ).toBe(
    '{"content":[{"attrs":{"blockId":"blk-lena1","indent":0,"textAlign":null},"content":[{"marks":[{"type":"bold"}],' +
      '"text":"a","type":"text"}],"type":"paragraph"}],"type":"doc"}',
  );
  expect(
    seedRead('["doc",{},[["paragraph",{"blockId":"blk-lenc1"},[["text",{},[],[],"hi"]]]]]'),
    "a struct may come as a sequence in field order",
  ).toBe(
    '{"content":[{"attrs":{"blockId":"blk-lenc1","indent":0,"textAlign":null},"content":[{"text":"hi","type":"text"}],' +
      '"type":"paragraph"}],"type":"doc"}',
  );
  expect(
    seedRead(
      '{"type":"doc","content":[{"type":"paragraph","attrs":{"blockId":"blk-lene1"},' +
        '"content":[{"type":"text","text":"b","marks":[["italic"]]}]}]}',
    ),
    "a mark as a sequence",
  ).toBe(
    '{"content":[{"attrs":{"blockId":"blk-lene1","indent":0,"textAlign":null},"content":[{"marks":[{"type":"italic"}],' +
      '"text":"b","type":"text"}],"type":"paragraph"}],"type":"doc"}',
  );
  const empty = /^\{"content":\[\{"attrs":\{"blockId":"[a-z0-9]{10}","indent":0,"textAlign":null\},"type":"paragraph"\}\],"type":"doc"\}$/;
  expect(seedRead('{"type":"doc","content":[{"type":"paragraph","attrs":null,"content":[]}]}'), "null attrs fail").toMatch(
    empty,
  );
  expect(seedRead('["doc",{},[],[],null,"extra"]'), "a sequence longer than the struct fails").toMatch(empty);
  expect(seedRead('{"content":[]}'), "a node needs its type").toMatch(empty);
  expect(seedRead('{"type":"doc","content":null}'), "null content fails").toMatch(empty);
});
