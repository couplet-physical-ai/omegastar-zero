// Distinct caret colours in a room: each person holds the lowest palette index nobody present holds and keeps it while
// they stay. A clash (two joined at once) goes to the earlier claim, then the lower hash; a person's tabs share one.
import type { Awareness } from "y-protocols/awareness";
import { claimOf, idHash, ROOM_COLORS, type Claim } from "./roomView";

export { claimOf, idHash, ROOM_COLORS, viewColors, type Claim } from "./roomView";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
type Peer = { client: number; id: string; claim: Claim | null };

/** Who keeps an index two people claim: the earlier claim, then the lower hash, then the lower id. */
function beats(a: { id: string; claim: Claim }, b: { id: string; claim: Claim }): boolean {
  if (a.claim.at !== b.claim.at) return a.claim.at < b.claim.at;
  const [ha, hb] = [idHash(a.id), idHash(b.id)];
  return ha !== hb ? ha < hb : a.id < b.id;
}

/** My claim, with my other tabs': the earliest of them, so every tab of a person converges on one. */
function ownBest(id: string, mine: Claim | null, others: Peer[]): Claim | null {
  let best = mine;
  for (const p of others) if (p.id === id && p.claim && (!best || p.claim.at < best.at)) best = p.claim;
  return best;
}

/** The claim this person should hold among `others` (every other client in the room). */
export function choose(id: string, mine: Claim | null, others: Peer[], now: number): Claim {
  const claim = ownBest(id, mine, others);
  const rivals = others.filter((p): p is Peer & { claim: Claim } => p.id !== id && !!p.claim);
  const lost = (c: Claim) => rivals.some((r) => r.claim.index === c.index && beats(r, { id, claim: c }));
  if (claim && !lost(claim)) return claim;
  const taken = new Set(rivals.map((r) => r.claim.index));
  const free = ROOM_COLORS.findIndex((_c, i) => !taken.has(i));
  // Ten colours, more people: share by hash, and keep it (no claim churn while the room is full).
  if (free < 0) return claim && claim.index === idHash(id) % ROOM_COLORS.length ? claim : { index: idHash(id) % ROOM_COLORS.length, at: now };
  return { index: free, at: now };
}

function peers(aw: Awareness): Peer[] {
  const out: Peer[] = [];
  aw.getStates().forEach((s, client) => {
    const user = isObj(s) && isObj(s.user) ? s.user : null;
    if (client !== aw.clientID && user && typeof user.id === "string") out.push({ client, id: user.id, claim: claimOf(user) });
  });
  return out;
}

/** Keeps this client's `user.color` the person's room colour while the editor lives (merged: other fields stay). */
export function claimRoomColor(aw: Awareness, id: string): () => void {
  const run = () => {
    const local = aw.getLocalState();
    if (!local) return;
    const user = isObj(local.user) ? local.user : {};
    const mine = claimOf(user);
    const next = choose(id, mine, peers(aw), Date.now());
    if (mine && mine.index === next.index && mine.at === next.at) return;
    aw.setLocalStateField("user", { ...user, color: ROOM_COLORS[next.index], colorAt: next.at });
  };
  aw.on("change", run);
  run();
  return () => aw.off("change", run);
}

/** A write of `user` (Tiptap's caret extension, the editor's own) merged into the current one: the host's fields
 * (a mode, say) and the room colour stay. */
export function mergedUser(aw: Awareness, next: unknown): Json {
  const local = aw.getLocalState();
  const cur = local && isObj(local.user) ? local.user : {};
  const claim = claimOf(cur);
  return { ...cur, ...(isObj(next) ? next : {}), ...(claim ? { color: cur.color, colorAt: cur.colorAt } : {}) };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
