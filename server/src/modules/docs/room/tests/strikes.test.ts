// The refusal loop bound: only refused updates are strikes, and a hold never grows from being asked about.
// The level decays and the table is capped.
// Against the shipped client's 200 ms retry, the steady state is one decode per minute.
// Times are whole milliseconds on the monotonic clock (Rust's `Instant` plus `Duration`s).

import { describe, expect, test } from "bun:test";

import { newId } from "../../../../core/index.ts";
import { CAP, DECAY, hold, Strikes } from "../depth/strikes.ts";

const TICK = 200; // ms

/** `Instant::now()`, whole so that sums stay exact. */
function now(): number {
  return Math.floor(performance.now());
}

/** A tab that retries every 200 ms (y-websocket after a synced open) for `run`: (decodes, upgrades held off). */
function hammer(s: Strikes, room: string, who: string, start: number, run: number): [number[], number] {
  const decodes: number[] = [];
  let held = 0;
  for (let t = 0; t < run; t += TICK) {
    if (s.held(room, who, start + t) !== null) {
      held += 1;
    } else {
      decodes.push(t);
      s.strike(room, who, start + t);
    }
  }
  return [decodes, held];
}

const secs = (ms: number): number => Math.floor(ms / 1000);

describe("room strikes", () => {
  test("holds climb 5 10 20 40 then 60 seconds", () => {
    const got = [1, 2, 3, 4, 5, 6, 7].map((l) => secs(hold(l)));
    expect(got).toEqual([5, 10, 20, 40, 60, 60, 60]);
  });

  test("the shipped retry loop costs one decode per minute", () => {
    const [s, room, who, start] = [new Strikes(CAP), newId(), newId(), now()];
    const [decodes, held] = hammer(s, room, who, start, 3_600_000);
    const firstMinute = decodes.filter((t) => secs(t) < 60).length;
    // 3 strikes, then after the 5, 10 and 20 s holds
    expect(firstMinute).toBe(6);
    const steady = decodes.slice(1).map((t, i) => secs(t - (decodes[i] as number))).slice(8);
    // one decode per 60 s once the level tops out
    expect(steady.every((gap) => gap === 60)).toBe(true);
    // an hour of hammering: 65 decodes instead of 18,000
    expect(decodes.length).toBe(65);
    // everything else is a cheap 429
    expect(held).toBeGreaterThan(17_000);
  });

  test("asking about a hold never extends it", () => {
    const [s, room, who, start] = [new Strikes(CAP), newId(), newId(), now()];
    for (let i = 0; i < 3; i++) s.strike(room, who, start + TICK * i);
    const lifted = start + TICK * 2 + hold(1);
    for (let i = 0; i < 1000; i++) {
      const polite = start + TICK * 3 + i;
      expect(s.held(room, who, polite)).not.toBeNull();
    }
    // the hold ends on time however often the WebSocket handshake was refused
    expect(s.held(room, who, lifted)).toBeNull();
  });

  test("the level decays after ten quiet minutes", () => {
    const [s, room, who, start] = [new Strikes(CAP), newId(), newId(), now()];
    hammer(s, room, who, start, 600_000);
    const quiet = start + 600_000 + DECAY;
    s.strike(room, who, quiet);
    // after a quiet spell one refusal is no hold
    expect(s.held(room, who, quiet)).toBeNull();
    s.strike(room, who, quiet + TICK);
    s.strike(room, who, quiet + TICK * 2);
    // and the ladder starts again at 5 s
    expect(s.held(room, who, quiet + TICK * 2)).toBe(hold(1));
  });

  test("another person or another room is never held", () => {
    const [s, room, start] = [new Strikes(CAP), newId(), now()];
    const [alice, bob] = [newId(), newId()];
    hammer(s, room, alice, start, 120_000);
    const at = start + 120_000;
    expect(s.held(room, alice, at)).not.toBeNull();
    // a second person in the room
    expect(s.held(room, bob, at)).toBeNull();
    // the same person in another room
    expect(s.held(newId(), alice, at)).toBeNull();
  });

  test("the table is capped quiet entries first then the longest quiet", () => {
    const [cap, start] = [100, now()];
    const s = new Strikes(cap);
    const heldRoom = newId();
    const held = newId();
    for (let i = 0; i < 3; i++) s.strike(heldRoom, held, start + TICK * i);
    const rooms = Array.from({ length: 10 * cap }, () => newId());
    rooms.forEach((room, i) => {
      s.strike(room, newId(), start + i);
      // never past the cap
      expect(s.len()).toBeLessThanOrEqual(cap);
    });
    expect(s.len()).toBe(cap);
    const late = start + DECAY + 1000;
    for (const room of rooms.slice(0, cap)) s.strike(room, newId(), late);
    // quiet entries made room
    expect(s.len()).toBe(cap);
  });
});
