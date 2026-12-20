// A write made while the room's update applies reaches the room.
// An editor can write to the doc from an observer of the room's change. That write is a local edit like any other.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { expect, it } from "vitest";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";

import { LiveProvider } from "./provider";
import type { SocketHandlers } from "./socket";

/** A sync frame of `kind` with `body` in it. */
function syncFrame(kind: number, body: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 0);
  encoding.writeVarUint(e, kind);
  encoding.writeVarUint8Array(e, body);
  return encoding.toUint8Array(e);
}

/** The Yjs updates in the sync frames the provider sent. */
function updatesIn(frames: readonly Uint8Array[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const f of frames) {
    const d = decoding.createDecoder(f);
    if (decoding.readVarUint(d) !== 0) continue;
    const kind = decoding.readVarUint(d);
    if (kind === sync.messageYjsUpdate || kind === sync.messageYjsSyncStep2) out.push(decoding.readVarUint8Array(d));
  }
  return out;
}

it("sends a write an observer makes while the room's update applies, and the doc's listeners hear it", () => {
  const web = new Y.Doc();
  const doc = new Y.Doc();
  let socket: SocketHandlers | null = null;
  const sent: Uint8Array[] = [];
  const provider = new LiveProvider("room", doc, { connect: (_id, h) => ((socket = h), { send: (f) => sent.push(f), close: () => undefined }) });
  const heard: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array, origin: unknown) => void (origin !== provider && heard.push(update)));
  provider.connect();
  const h = socket as SocketHandlers | null;
  if (!h) throw new Error("no socket");
  h.open();
  h.message(syncFrame(sync.messageYjsSyncStep2, Y.encodeStateAsUpdate(web)));
  // As an editor's binding does: a change from the room makes this window write its own entry.
  const inbox = doc.getArray<string>("inbox");
  doc.getText("t").observe((event) => {
    if (event.transaction.origin === provider) inbox.push(["mine"]);
  });
  const before = sent.length;
  web.getText("t").insert(0, "from the web");
  h.message(syncFrame(sync.messageYjsUpdate, Y.encodeStateAsUpdate(web)));
  expect(inbox.toArray()).toEqual(["mine"]);
  // The disk copy and the room hear the write.
  expect(heard).toHaveLength(1);
  for (const update of updatesIn(sent.slice(before))) Y.applyUpdate(web, update);
  expect(web.getArray<string>("inbox").toArray()).toEqual(["mine"]);
  provider.destroy();
});
