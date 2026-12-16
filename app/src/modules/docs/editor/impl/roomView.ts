// What a peer's colour is in this window, with no claiming: the palette, a claim read from awareness, and the colour
// an unclaimed peer is drawn in. docs-app's readers import this alone (the claim logic stays in roomColor.ts).

/** docs-app's presence palette, same order (its avatar dots read `user.color`, so dot and caret always match). */
export const ROOM_COLORS = ["#d9480f", "#2b8a3e", "#1c7ed6", "#9c36b5", "#c2255c", "#0b7285", "#e67700", "#5f3dc4", "#5c940d", "#364fc7"];

export type Claim = { index: number; at: number };
type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** docs-app's userColor hash of a person id. */
export function idHash(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h;
}

/** The claim a `user` field carries: a palette colour and when it was taken. */
export function claimOf(user: unknown): Claim | null {
  if (!isObj(user) || typeof user.colorAt !== "number" || !Number.isFinite(user.colorAt)) return null;
  const index = ROOM_COLORS.indexOf(user.color as string);
  return index < 0 ? null : { index, at: user.colorAt };
}

const userId = (user: Json | null, client: number) => (user && typeof user.id === "string" ? user.id : `client-${client}`);

/** Colours for peers that hold no claim (a raw socket client, an MCP agent), by the same rule from this window's view:
 * the lowest index no claim holds, in hash order of their ids; their own colour is ignored. */
export function viewColors(states: Map<number, unknown>, self: number): Map<number, string> {
  const taken = new Set<number>();
  const unclaimed: [string, number][] = [];
  states.forEach((s, client) => {
    const user = isObj(s) && isObj(s.user) ? s.user : null;
    const claim = claimOf(user);
    if (claim) taken.add(claim.index);
    else if (client !== self) unclaimed.push([userId(user, client), client]);
  });
  unclaimed.sort(([a], [b]) => idHash(a) - idHash(b) || (a < b ? -1 : a > b ? 1 : 0));
  const byId = new Map<string, number>();
  const out = new Map<number, string>();
  for (const [id, client] of unclaimed) {
    if (!byId.has(id)) byId.set(id, nextFree(taken, id));
    out.set(client, ROOM_COLORS[byId.get(id)!]!);
  }
  return out;
}

function nextFree(taken: Set<number>, id: string): number {
  const free = ROOM_COLORS.findIndex((_c, i) => !taken.has(i));
  const index = free < 0 ? idHash(id) % ROOM_COLORS.length : free;
  taken.add(index);
  return index;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
