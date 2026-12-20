// A joiner whose room holds only the server's seed of the file it parsed.
// The binding learns the room's keys and applies nothing over the parse.
// A room with any change since the seed is applied as before, and remote edits keep arriving.
import { type WorkbookChange, createEditSession } from "ooxml-core/xlsx";
import { bindWorkbookSession, readSharedWorkbook, writeSharedWorkbook } from "ooxml-core/xlsx/collab";
import { loadWorkbook, saveWorkbook } from "ooxml-core/xlsx/load";
import { describe, expect, it } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import { holdsOnlySeed, openRoom, sha256Of } from "./collab";

const SERVER_CLIENT = 0x6f6d7a;
const CSV = `name,count\n${Array.from({ length: 200 }, (_, i) => `row ${i},${i}`).join("\n")}\n`;

/** The file: 201 rows and some merged ranges (`csv` is its text before that). */
async function fileBytes(csv = CSV): Promise<Uint8Array> {
  const book = await loadWorkbook(new TextEncoder().encode(csv));
  const sheet = book.sheets[0];
  if (!sheet) throw new Error("no sheet");
  sheet.merges = Array.from({ length: 50 }, (_, i) => ({ start: { row: 2 * i + 1, col: 2 }, end: { row: 2 * i + 2, col: 3 } }));
  return new Uint8Array(await saveWorkbook(book, "xlsx"));
}

/** The room as the server makes it: its seed written from the file, then the omz map naming that write. */
async function seededRoom(bytes: Uint8Array): Promise<Y.Doc> {
  const seed = new Y.Doc();
  writeSharedWorkbook(seed, await loadWorkbook(bytes));
  const server = new Y.Doc();
  server.clientID = SERVER_CLIENT;
  Y.applyUpdate(server, Y.encodeStateAsUpdate(seed));
  const omz = server.getMap<unknown>("omz");
  omz.set("kind", "xlsx");
  omz.set("seed", { [String(seed.clientID)]: Y.getState(seed.store, seed.clientID) });
  omz.set("seedSha256", await sha256Of(bytes));
  return server;
}

/** Another editor sets a cell in the room. */
async function peerSets(room: Y.Doc, bytes: Uint8Array, row: number, col: number, value: string) {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(room));
  const book = readSharedWorkbook(peer, await loadWorkbook(bytes));
  book.sheets[0]?.rows.get(row)?.set(col, { value });
  writeSharedWorkbook(peer, book);
  Y.applyUpdate(room, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(room)));
}

/** A joiner: the room's state in its doc, the file parsed, the binding over both. */
async function join(room: Y.Doc, bytes: Uint8Array) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(room));
  const edit = createEditSession(await loadWorkbook(bytes));
  const external: WorkbookChange[] = [];
  edit.onChange((change) => void (change.external && external.push(change)));
  const parsed = await sha256Of(bytes);
  const seedOnly = holdsOnlySeed(doc, parsed);
  const binding = bindWorkbookSession(openRoom({ itemId: "file", doc, awareness: new Awareness(doc), parsed: () => parsed }), edit);
  const cell = (row: number, col: number) => edit.workbook.sheets[0]?.rows.get(row)?.get(col)?.value;
  return { doc, edit, external, seedOnly, binding, cell };
}

describe("joining a spreadsheet room", () => {
  it("applies nothing over the parse when the room holds only the seed, and still takes remote edits", async () => {
    const bytes = await fileBytes();
    const room = await seededRoom(bytes);
    const me = await join(room, bytes);
    expect(me.seedOnly).toBe(true);
    expect(me.external).toHaveLength(0);
    expect(me.cell(1, 0)).toBe("row 0");
    expect(me.edit.workbook.sheets[0]?.merges).toHaveLength(50);
    expect(me.binding.sheetKey(0)).toBeDefined();
    // A remote edit after the join is applied and shown.
    await peerSets(room, bytes, 3, 0, "theirs");
    Y.applyUpdate(me.doc, Y.encodeStateAsUpdate(room, Y.encodeStateVector(me.doc)));
    expect(me.cell(3, 0)).toBe("theirs");
    expect(me.external.length).toBeGreaterThan(0);
    expect(holdsOnlySeed(me.doc, await sha256Of(bytes))).toBe(false);
    me.binding.dispose();
  });

  it("applies the room over the parse when it changed since the seed", async () => {
    const bytes = await fileBytes();
    const room = await seededRoom(bytes);
    await peerSets(room, bytes, 5, 0, "edited");
    const me = await join(room, bytes);
    expect(me.seedOnly).toBe(false);
    expect(me.cell(5, 0)).toBe("edited");
    me.binding.dispose();
  });

  it("applies the room when an older server named no seed", async () => {
    const bytes = await fileBytes();
    const room = await seededRoom(bytes);
    room.getMap<unknown>("omz").delete("seed");
    const me = await join(room, bytes);
    expect(me.seedOnly).toBe(false);
    // The full apply ran: it reports the room's sheet as a remote change.
    expect(me.external.length).toBeGreaterThan(0);
    expect(me.cell(1, 0)).toBe("row 0");
    me.binding.dispose();
  });

  it("shows the new content when the file was replaced after the editor read it: the room is applied over the old parse", async () => {
    const old = await fileBytes();
    // The file was replaced: the room started over on the new bytes. The editor had read the old ones.
    const replaced = await fileBytes(CSV.replace("row 0,0", "replaced,1"));
    const room = await seededRoom(replaced);
    const me = await join(room, old);
    expect(me.seedOnly).toBe(false);
    expect(me.cell(1, 0)).toBe("replaced");
    me.binding.dispose();
  });

  it("applies the room when the bytes parsed could not be named", async () => {
    const bytes = await fileBytes();
    const room = await seededRoom(bytes);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room));
    expect(holdsOnlySeed(doc, await sha256Of(bytes))).toBe(true);
    expect(holdsOnlySeed(doc, null)).toBe(false);
  });

  it("applies the room when a seed cell was deleted since the seed", async () => {
    const bytes = await fileBytes();
    const room = await seededRoom(bytes);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(room));
    const book = readSharedWorkbook(peer, await loadWorkbook(bytes));
    book.sheets[0]?.rows.get(7)?.delete(0);
    writeSharedWorkbook(peer, book);
    Y.applyUpdate(room, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(room)));
    const me = await join(room, bytes);
    expect(me.seedOnly).toBe(false);
    expect(me.cell(7, 0)).toBeUndefined();
    me.binding.dispose();
  });
});
