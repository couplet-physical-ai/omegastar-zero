// What this client holds that the server does not (after a 4409 downgrade, a 4401/4403/4404 close, or offline):
// Yjs only, a light path the host imports beside its provider. Plain text of the changed blocks is for copying;
// rendering them (e.g. with DocDiff) is the host's choice.
import * as Y from "yjs";

export interface ServerState {
  /** The server's state vector (its SyncStep1, or `GET …/state`). */
  stateVector: Uint8Array;
  /** Any server update carrying its delete set (its SyncStep2 to this client, or `GET …/state`): without it,
   * deletions of text the server already had are not counted. */
  update?: Uint8Array;
}

export interface UnsentChanges {
  unsent: boolean;
  /** Top-level blocks with unsent changes (a removed block counts; it has no text). */
  blocks: number;
  /** Plain text of the changed blocks as this client has them, blocks separated by a blank line. */
  text: string;
}

/** Yjs internals read structurally: the item list behind a type, its attribute items, the item that holds it. */
interface ItemLike {
  id: Y.ID;
  deleted: boolean;
  right: ItemLike | null;
  content: { type?: TypeLike };
}
interface TypeLike {
  _start: ItemLike | null;
  _map: Map<string, ItemLike>;
  _item: ItemLike | null;
}

interface Judge {
  sv: Map<number, number>;
  ds: ReturnType<typeof Y.decodeUpdate>["ds"] | null;
}

const known = (j: Judge, id: Y.ID) => id.clock < (j.sv.get(id.client) ?? 0);
/** Inserted here since the server's state (and still there), or deleted here while the server still has it. */
const unsentItem = (j: Judge, it: ItemLike) =>
  it.deleted ? known(j, it.id) && !!j.ds && !Y.isDeleted(j.ds, it.id) : !known(j, it.id);

function touched(j: Judge, t: TypeLike): boolean {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (const it of t._map.values()) if (unsentItem(j, it)) return true;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (let it = t._start; it; it = it.right) {
    if (unsentItem(j, it)) return true;
    if (!it.deleted && it.content.type && touched(j, it.content.type)) return true;
  }
  return false;
}

function plain(el: Y.XmlElement | Y.XmlText): string {
  if (typeof (el as Y.XmlText).toDelta === "function") {
    return ((el as Y.XmlText).toDelta() as { insert: unknown }[]).map((d) => (typeof d.insert === "string" ? d.insert : "")).join("");
  }
  const kids = (el as Y.XmlElement).toArray() as (Y.XmlElement | Y.XmlText)[];
  const inline = kids.every((k) => typeof (k as Y.XmlText).toDelta === "function");
  return kids.map(plain).join(inline ? "" : "\n");
}

export function unsentChanges(doc: Y.Doc, server: Uint8Array | ServerState, field = "default"): UnsentChanges {
  const s = server instanceof Uint8Array ? { stateVector: server } : server;
  const j: Judge = { sv: Y.decodeStateVector(s.stateVector), ds: s.update ? Y.decodeUpdate(s.update).ds : null };
  const frag = doc.getXmlFragment(field) as unknown as TypeLike;
  const texts: string[] = [];
  let blocks = 0;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (let it = frag._start; it; it = it.right) {
    const type = it.content.type;
    if (!unsentItem(j, it) && (it.deleted || !type || !touched(j, type))) continue;
    blocks += 1;
    if (!it.deleted && type) texts.push(plain(type as unknown as Y.XmlElement));
  }
  return { unsent: blocks > 0, blocks, text: texts.join("\n\n") };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
