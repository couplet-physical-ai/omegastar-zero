// @vitest-environment jsdom
// Room colours: up to ten people in a room each hold a distinct colour, kept while they stay; a person's tabs share
// one; a clash at the same moment goes by hash; an eleventh person shares one without churn; host fields survive.
import "../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { choose, claimOf, claimRoomColor, ROOM_COLORS, viewColors } from "./roomColor";
import { saneAwareness } from "./presence";

type Client = { aw: Awareness; id: string; stop: () => void };
const room: Client[] = [];
const people = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `0198a4c2-5b7e-7d3f-9a1b-${String(from + i).padStart(12, "0")}`);

/** Every client's updates reach every other at once, as a relay would (until nothing changes). */
function join(id: string, at = Date.now()): Client {
  const aw = new Awareness(new Y.Doc());
  aw.setLocalStateField("user", { id, name: id.slice(-2), color: "#000000", mode: "editing" });
  aw.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
    if (origin === "relay") return;
    const update = encodeAwarenessUpdate(aw, [...added!, ...updated!, ...removed!]);
    for (const c of room) if (c.aw !== aw) applyAwarenessUpdate(c.aw, update, "relay");
  });
  for (const c of room) applyAwarenessUpdate(aw, encodeAwarenessUpdate(c.aw, [c.aw.clientID]), "relay");
  const now = Date.now;
  Date.now = () => at;
  const client = { aw, id, stop: () => {} };
  room.push(client);
  try {
    client.stop = claimRoomColor(aw, id);
  } finally {
    Date.now = now;
  }
  return client;
}

function leave(c: Client) {
  c.stop();
  c.aw.setLocalState(null);
  room.splice(room.indexOf(c), 1);
  c.aw.destroy();
}

/** What every client sees for each client: one colour per client, the same in every view. */
function colours(): string[] {
  const seen = room.map((viewer) => room.map((c) => (viewer.aw.getStates().get(c.aw.clientID)?.user as { color?: string })?.color));
  for (const v of seen) expect(v).toEqual(seen[0]);
  return seen[0] as string[];
}

afterEach(() => {
  while (room.length) leave(room[room.length - 1]!);
});

const peer = (id: string) => ({ client: 2, id, claim: { index: 0, at: 5 } });

describe("room colours", () => {
  it("ten people joining one by one hold the ten colours in palette order", () => {
    people(10).forEach((id, i) => join(id, 1000 + i));
    expect(colours()).toEqual(ROOM_COLORS);
  });

  it("people who stay keep their colour when others leave; a newcomer takes the lowest free one", () => {
    const [a, b, c] = people(3).map((id, i) => join(id, 1000 + i));
    leave(b!);
    expect(colours()).toEqual([ROOM_COLORS[0], ROOM_COLORS[2]]);
    join(people(1, 7)[0]!, 2000);
    expect(colours()).toEqual([ROOM_COLORS[0], ROOM_COLORS[2], ROOM_COLORS[1]]);
    expect([a, c].map((x) => claimOf(x!.aw.getLocalState()!.user)?.at)).toEqual([1000, 1002]);
  });

  it("a newcomer never takes a colour from someone already in the room, whatever the hashes", () => {
    for (const [first, second] of [people(2), people(2).toReversed()]) {
      const a = join(first!, 1000);
      join(second!, 999_999);
      expect(colours()).toEqual([ROOM_COLORS[0], ROOM_COLORS[1]]);
      expect(claimOf(a.aw.getLocalState()!.user)).toEqual({ index: 0, at: 1000 });
      while (room.length) leave(room[room.length - 1]!);
    }
  });

  it("two claims of one colour at the same moment: the lower hash keeps it, the other moves", () => {
    const [x, y] = people(2);
    const keepX = choose(x!, { index: 0, at: 5 }, [peer(y!)], 9);
    const keepY = choose(y!, { index: 0, at: 5 }, [peer(x!)], 9);
    expect([keepX.index, keepY.index].toSorted()).toEqual([0, 1]);
  });

  it("a person's tabs share one colour", () => {
    const [a, b] = people(2);
    join(a!, 1000);
    join(b!, 1001);
    join(a!, 1002);
    expect(colours()).toEqual([ROOM_COLORS[0], ROOM_COLORS[1], ROOM_COLORS[0]]);
  });

  it("an eleventh person shares a colour by hash and keeps it: no claim churn", () => {
    people(10).forEach((id, i) => join(id, 1000 + i));
    const eleventh = join(people(1, 10)[0]!, 5000);
    const claim = claimOf(eleventh.aw.getLocalState()!.user);
    let writes = 0;
    eleventh.aw.on("update", (_c: unknown, origin: unknown) => void (origin === "local" || origin === undefined ? (writes += 1) : 0));
    leave(join(people(1, 20)[0]!, 6000));
    expect([claimOf(eleventh.aw.getLocalState()!.user), writes]).toEqual([claim, 0]);
  });

  it("a user write through the editor's awareness keeps the host's fields and the room colour", () => {
    const a = join(people(1)[0]!, 1000);
    saneAwareness(a.aw).setLocalStateField("user", { id: a.id, name: "Renamed", color: "#123456" });
    expect(a.aw.getLocalState()!.user).toEqual({ id: a.id, name: "Renamed", color: ROOM_COLORS[0], colorAt: 1000, mode: "editing" });
  });

  it("a peer without a claim (a raw socket client, an MCP agent) is drawn in a free colour, never its own", () => {
    const [a, b] = people(2).map((id, i) => join(id, 1000 + i));
    const raw = (state: Record<string, unknown>) => {
      const aw = new Awareness(new Y.Doc());
      aw.setLocalState(state);
      applyAwarenessUpdate(a!.aw, encodeAwarenessUpdate(aw, [aw.clientID]), "relay");
      return aw;
    };
    const clashing = raw({ user: { id: "agent-1", name: "Scribe", color: ROOM_COLORS[0] }, agent: { id: "agent-1", name: "Scribe" } });
    const noColour = raw({ user: { name: "Raw" } });
    const drawn = (c: Awareness) => (saneAwareness(a!.aw).getStates().get(c.clientID)!.user as { color: string }).color;
    expect(new Set([ROOM_COLORS[0], ROOM_COLORS[1], drawn(clashing), drawn(noColour)]).size).toBe(4);
    expect([drawn(clashing), drawn(noColour)].every((c) => ROOM_COLORS.slice(2).includes(c))).toBe(true);
    expect(viewColors(a!.aw.getStates(), a!.aw.clientID)).toEqual(viewColors(b!.aw.getStates(), b!.aw.clientID).set(clashing.clientID, drawn(clashing)).set(noColour.clientID, drawn(noColour)));
    expect((saneAwareness(a!.aw).getStates().get(b!.aw.clientID)!.user as { color: string }).color).toBe(ROOM_COLORS[1]);
    for (const aw of [clashing, noColour]) aw.destroy();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
