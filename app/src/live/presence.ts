// Who else is in a live room (a Docs page, a Drive file): the room's awareness states as people (one per person,
// agents marked), each with the caret colour the editor claimed for them, whether they edit or read, and the window
// to jump to or follow.

import { useEffect, useState } from "react";
import type { Awareness } from "y-protocols/awareness";
import { ROOM_COLORS, viewColors } from "./colors";

export interface Present {
  /** One per person (or agent for a person): `person`, or `person:agent`. */
  key: string;
  id: string;
  name: string;
  email: string;
  /** Their caret colour: the colour the editor claimed for them in this room (awareness `user.color`). */
  color: string;
  avatar?: string;
  agent?: string;
  /** An agent in the room for no person (its awareness user is the agent): `name` is the agent's. */
  solo?: boolean;
  /** The awareness client to jump to or follow: of a person's windows, the one heard from last. */
  client: number;
  /** Their window has the page editable, or open to read (agents writing are editing). */
  mode: "editing" | "viewing";
}

// Caret colours: mid-lightness hues that read on white and on near-black (presence only, never borders). The editor
// claims one per person per room in this order (lowest free), so ten people never share one.
export const COLORS = ROOM_COLORS;

/** Until the editor's claim arrives: a stable colour from the id. */
export function userColor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length] ?? "";
}

type User = { id?: string; name?: string; email?: string; color?: string; avatar?: string; mode?: string };
type State = { user?: User; agent?: { id?: string; name?: string } };

/** `color`: the room colour the editor draws their caret in (their claim, or this window's view for one without). */
function onePerson(client: number, s: State, drawn?: string): Present | null {
  const u = s.user;
  if (!u?.id) return null;
  const color = drawn || u.color || userColor(u.id);
  if (s.agent?.id && u.id === s.agent.id) {
    const name = s.agent.name?.trim() || u.name?.trim() || "An agent";
    return { key: u.id, id: u.id, name, email: "", color, agent: name, solo: true, client, mode: "editing" };
  }
  const key = s.agent?.id ? `${u.id}:${s.agent.id}` : u.id;
  const mode = s.agent?.id || u.mode === "editing" ? "editing" : "viewing";
  const base = { key, id: u.id, name: u.name || u.email || "Someone", email: u.email ?? "", color, client, mode } as const;
  return { ...base, ...(u.avatar ? { avatar: u.avatar } : {}), ...(s.agent?.name ? { agent: s.agent.name } : {}) };
}

/** The people in the room other than this window (one per person: their latest window; an agent writing for someone
 *  shows as them + agent), in the order this window first saw them. */
export function present(aw: Awareness, selfId: string, order: Map<string, number> = new Map()): Present[] {
  const out = new Map<string, Present>();
  const heard = (c: number) => aw.meta.get(c)?.lastUpdated ?? 0;
  const colors = viewColors(aw.getStates(), aw.clientID);
  for (const [client, raw] of aw.getStates()) {
    if (client === aw.clientID) continue;
    const s = raw as State;
    const p = onePerson(client, s, colors.get(client));
    if (!p || (p.id === selfId && !s.agent?.id)) continue;
    const had = out.get(p.key);
    if (!had || heard(client) >= heard(had.client)) out.set(p.key, p);
  }
  for (const k of out.keys()) if (!order.has(k)) order.set(k, order.size);
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  return [...out.values()].sort((a, b) => order.get(a.key)! - order.get(b.key)!);
}

/** Presence while mounted: re-renders when who is here, their window, colour or mode changes (never on caret moves). */
export function usePresence(aw: Awareness | null, selfId: string): Present[] {
  const [list, setList] = useState<Present[]>([]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    if (!aw) return setList([]);
    let last = "";
    const order = new Map<string, number>();
    const read = () => {
      const next = present(aw, selfId, order);
      const sig = next.map((p) => `${p.key}|${p.client}|${p.name}|${p.color}|${p.mode}|${p.avatar ?? ""}`).join(",");
      if (sig === last) return;
      last = sig;
      setList(next);
    };
    read();
    aw.on("change", read);
    return () => aw.off("change", read);
  }, [aw, selfId]);
  return list;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
