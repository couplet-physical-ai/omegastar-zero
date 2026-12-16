// @vitest-environment node
// Saved vs a failing store (docs-editor's dev server, room fail1011-<n>-h<ms>-…, §9 acks; DOCS_FAILSTORE=ws://…):

/** Never "saved" while the stored text lacks a write, "saved" once it is back. */

import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { LiveProvider } from "./live";
import type { SocketFactory } from "./transport";

const BASE = process.env.DOCS_FAILSTORE ?? "";
const HTTP = BASE.replace(/^ws/, "http");

/** A raw y-websocket socket to the dev server's room (the room is the path; `ack=1` asks for §9 acks). */
const devSocket: SocketFactory = (room, h) => {
  const ws = new WebSocket(`${BASE}/${room}?ack=1`);
  ws.binaryType = "arraybuffer";
  let done = false;
  const end = (code: number, reason: string) => void (!done && ((done = true), h.closed(code, reason)));
  ws.addEventListener("open", () => !done && h.open());
  ws.addEventListener("message", (ev) => !done && ev.data instanceof ArrayBuffer && h.message(new Uint8Array(ev.data)));
  ws.addEventListener("close", (ev) => end(ev.code || 1006, ev.reason));
  return { send: (f) => ws.readyState === 1 && ws.send(f as Uint8Array<ArrayBuffer>), close: () => (ws.close(), end(1000, "closed")) };
};

const stored = async (room: string) => (await (await fetch(`${HTTP}/debug/room?name=${room}`, { signal: AbortSignal.timeout(5000) })).json()) as { xml: string; log: { at: number; code: number }[] };

function write(doc: Y.Doc, text: string) {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment("default").push([p]);
}

interface Seen {
  t: number;
  saving: string | null | undefined;
  status: string;
  lacking: string[];
}

async function run(n: number, holdMs: number, writes: number[]) {
  const room = `fail1011-${n}-h${holdMs}-app${Date.now().toString(36)}`;
  const doc = new Y.Doc();
  const p = new LiveProvider(room, doc, { connect: devSocket, probe: async () => null });
  const t0 = Date.now();
  const written: string[] = [];
  const seen: Seen[] = [];
  const checks: Promise<void>[] = [];
  p.onState((s) => {
    const at = Date.now() - t0;
    const mine = [...written];
    // Saved must mean stored: what the store holds right after that moment has every write made before it.
    if (s.saving === "saved") checks.push(stored(room).then((r) => void seen.push({ t: at, saving: s.saving, status: s.status, lacking: mine.filter((w) => !r.xml.includes(w)) })));
    else seen.push({ t: at, saving: s.saving, status: s.status, lacking: [] });
  });
  p.connect();
  for (const [i, at] of writes.entries()) {
    await new Promise((r) => setTimeout(r, Math.max(0, at - (Date.now() - t0))));
    const w = `write ${i} at ${at} ms`;
    written.push(w);
    write(doc, w);
  }
  const deadline = Date.now() + n * (holdMs + 20_000) + 30_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const r = await stored(room);
    if (p.current.saving === "saved" && written.every((w) => r.xml.includes(w)) && r.log.filter((l) => l.code === 1011).length >= n) break;
  }
  await Promise.all(checks);
  const end = await stored(room);
  p.destroy();
  return { room, seen: seen.toSorted((a, b) => a.t - b.t), end, written, final: p.current.saving };
}

describe.skipIf(!BASE)("saved indicator against a failing store (docs-editor dev server)", () => {
  it.each([
    [2, 3_000, [300, 1_500, 4_200]],
    [5, 11_000, [300, 6_000, 12_500, 30_000]],
  ])("n=%i, writes dropped for %i ms each time: never saved while a write is missing, saved after recovery", async (n, holdMs, writes) => {
    const r = await run(n, holdMs, writes);
    console.log(JSON.stringify({ room: r.room, failures: r.end.log, timeline: r.seen.map((s) => `${s.t} ${s.status}/${s.saving}${s.lacking.length ? ` LACKING ${s.lacking.length}` : ""}`) }));
    expect(r.end.log.filter((l) => l.code === 1011)).toHaveLength(n);
    expect(r.seen.filter((s) => s.lacking.length)).toEqual([]);
    expect(r.final).toBe("saved");
    for (const w of r.written) expect(r.end.xml).toContain(w);
    // The first write sat in a failing window: it read as not saved first, then saved.
    const firstSaved = r.seen.find((s) => s.saving === "saved");
    expect(firstSaved && firstSaved.t).toBeGreaterThan(holdMs);
  }, 240_000);
});
