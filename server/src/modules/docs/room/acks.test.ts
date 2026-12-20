import { describe, expect, test } from "bun:test";

import { Acks, COUNT_TAG, countMessage, NEAR_FULL_TAG, nearFullMessage } from "./acks.ts";
import type { Taken } from "./index.ts";

function taken(ticket: number, owed: [number, number][]): Taken {
  return { applied: { missing: false, added: false }, ticket, owed: new Map(owed) } as Taken;
}

describe("acks", () => {
  test("a batch lacking content is acked once a later batch settles it", () => {
    const acks = new Acks();
    acks.record(2, taken(1, [[7, 3]]));
    expect(acks.lastTicket()).toBeNull();
    expect(acks.owed().size).toBeGreaterThan(0);
    expect(acks.due(Number.MAX_SAFE_INTEGER - 1)).toBeNull();
    acks.record(1, taken(4, []));
    expect(acks.owed().size).toBe(0);
    expect(acks.lastTicket()).toBe(4);
    expect(acks.due(3)).toBeNull();
    expect(acks.due(4)).toBe(3);
    expect(acks.due(4)).toBeNull();
  });

  test("counts encode as varuint custom messages", () => {
    expect(COUNT_TAG).toBe(102);
    expect([...countMessage(0)]).toEqual([102, 1, 0]);
    expect([...countMessage(5)]).toEqual([102, 1, 5]);
    expect([...countMessage(300)]).toEqual([102, 2, 0xac, 0x02]);
    expect(NEAR_FULL_TAG).toBe(103);
    expect([...nearFullMessage(300, 400)]).toEqual([103, 4, 0xac, 0x02, 0x90, 0x03]);
  });

  test("a socket that may not write is never acknowledged again", async () => {
    const acks = new Acks();
    acks.record(1, taken(2, []));
    await acks.nudged();
    acks.record(1, { applied: { missing: false, added: false }, ticket: null, owed: new Map() } as Taken);
    acks.record(1, taken(3, []));
    expect(acks.due(10)).toBe(1);
    expect(acks.lastTicket()).toBeNull();
  });
});
