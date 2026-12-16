// Presence is untrusted input from every peer. y-tiptap turns each remote `cursor` into Yjs positions and throws on a
// malformed one inside a plugin, which would break this editor; so the caret plugin sees only well-formed states.
import type { Awareness } from "y-protocols/awareness";
import type { DocUser } from "../types";
import { markActive, markDim, markGone } from "./carets";
import { mergedUser } from "./roomColor";
import { viewColors } from "./roomView";

type Json = Record<string, unknown>;
type Id = { client: number; clock: number };

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is Id => isObj(v) && Number.isSafeInteger(v.client) && Number.isSafeInteger(v.clock) && (v.client as number) >= 0 && (v.clock as number) >= 0;
const isOptId = (v: unknown) => v == null || isId(v);
const isTname = (v: unknown) => v == null || (typeof v === "string" && v.length <= 64);

/** A relative position Yjs can resolve without throwing: exactly one anchor (item, type or root name). */
export function isRelPos(v: unknown): boolean {
  if (!isObj(v) || !isOptId(v.item) || !isOptId(v.type) || !isTname(v.tname)) return false;
  if (v.assoc != null && typeof v.assoc !== "number") return false;
  return v.item != null || v.type != null || v.tname != null;
}

const isCursor = (c: unknown) => isObj(c) && isRelPos(c.anchor) && isRelPos(c.head);

/** The agent comes only from the top-level `agent` the server sets (it strips a peer's own); never `user.agent`. */
const agentOf = (s: Json) => (isObj(s.agent) && typeof s.agent.name === "string" ? { name: s.agent.name } : null);

/** Where a peer's caret was when their focus left the editor (y-tiptap's lastSelection, focused false): kept on
 * screen, dimmed, until they leave or their tab has been hidden a minute. */
function lastCaret(s: Json, field: string): Json | null {
  const e = isObj(s.lastSelection) ? s.lastSelection[field] : null;
  return s.cursor == null && isObj(e) && e.focused === false && isRelPos(e.head) ? { anchor: e.head, head: e.head } : null;
}

/** A peer's state as the caret plugin may read it: odd cursors dropped, user always an object with our fields. */
function saneState(s: unknown, client: number, field: string, color?: string): Json | null {
  if (!isObj(s)) return null;
  const last = lastCaret(s, field);
  const user = { ...(isObj(s.user) ? s.user : {}), agent: agentOf(s), client, ...(color ? { color } : {}), ...(last ? { dim: true } : {}) };
  return { ...s, user, cursor: last ?? (s.cursor != null && isCursor(s.cursor) ? s.cursor : null) };
}

/** Peers' states as this editor draws them (a peer without a room-colour claim gets one from this window's view). */
function saneStates(aw: Awareness, field: string): Map<number, Json> {
  const out = new Map<number, Json>();
  const colors = viewColors(aw.getStates(), aw.clientID);
  aw.getStates().forEach((s, id) => {
    const v = id === aw.clientID ? s : saneState(s, id, field, colors.get(id));
    if (v) out.set(id, v);
  });
  return out;
}

type Changes = { added: number[]; updated: number[]; removed: number[] };
/** Per awareness: the editors watching it and how to stop (the host's awareness outlives an editor, and a remount
 * builds the new editor before the old one is destroyed). */
const watched = new WeakMap<Awareness, { editors: number; stop: () => void }>();
const signature = (s: unknown) => (isObj(s) ? JSON.stringify([s.cursor ?? null, s.lastSelection ?? null]) : "");

function touched(aw: Awareness, seen: Map<number, string>, id: number): void {
  const s: unknown = aw.getStates().get(id);
  const sig = signature(s);
  if (id === aw.clientID || seen.get(id) === sig) return;
  seen.set(id, sig);
  if (isObj(s) && s.cursor != null) markActive(id);
  markDim(id, isObj(s) && s.cursor == null);
}

/** A peer counts as active when its cursor or selection really changed (typing moves it too). One per editor. */
export function watchActivity(aw: Awareness): void {
  const w = watched.get(aw);
  if (w) return void (w.editors += 1);
  const seen = new Map<number, string>();
  const on = ({ added, updated, removed }: Changes) => {
    removed.forEach((id) => {
      seen.delete(id);
      markGone(id);
    });
    [...added, ...updated].forEach((id) => touched(aw, seen, id));
  };
  aw.on("change", on);
  const stop = () => {
    aw.off("change", on);
    seen.forEach((_s, id) => markGone(id));
  };
  watched.set(aw, { editors: 1, stop });
}

/** An editor is gone: when it was the last on this awareness, its peers' labels stop (and their timer). */
export function unwatchActivity(aw: Awareness): void {
  const w = watched.get(aw);
  if (!w || (w.editors -= 1) > 0) return;
  w.stop();
  watched.delete(aw);
}

/** The same awareness, read through a filter (events go straight to it; a `user` write is merged, never replaced). */
export function saneAwareness(aw: Awareness, field = "default"): Awareness {
  const setField = (key: string, value: unknown) => aw.setLocalStateField(key, key === "user" ? mergedUser(aw, value) : value);
  return new Proxy(aw, {
    get(target, prop) {
      if (prop === "getStates") return () => saneStates(target, field);
      if (prop === "states") return saneStates(target, field);
      if (prop === "setLocalStateField") return setField;
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const AVATAR = /^(https:\/\/|\/(?!\/))\S*$/;

/** What this client publishes about its person: bounded fields, so the state stays far below the relay's 8 KiB cap. */
export function awarenessUser(u: DocUser): Record<string, string> {
  const out: Record<string, string> = { id: clip(u.id, 128), name: clip(u.name, 120), email: clip(u.email, 254), color: clip(u.color, 16) };
  if (u.avatar && u.avatar.length <= 1024 && AVATAR.test(u.avatar)) out.avatar = u.avatar;
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
