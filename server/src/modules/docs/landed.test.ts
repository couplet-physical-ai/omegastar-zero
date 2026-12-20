import { describe, expect, test } from "bun:test";

import { newId } from "../../core/index.ts";

import { Counters } from "./health.ts";
import { MAX_PENDING_COMPLETIONS, Pending, admit, waiting } from "./landed.ts";

function admits(page: string): boolean {
  try {
    admit(page);
    return true;
  } catch {
    return false;
  }
}

describe("landed", () => {
  test("a waiting completion shows in the health gauge until it ends", () => {
    const counters = new Counters();
    const gauge = () => counters.pending_completions;
    const first = new Pending(newId(), counters);
    const second = new Pending(newId(), counters);
    expect(gauge()).toBe(2);
    first.release();
    expect(gauge()).toBe(1);
    second.release();
    expect(gauge()).toBe(0);
  });

  test("a page with too many waiting completions refuses new writes", () => {
    const page = newId();
    const other = newId();
    const held: Pending[] = Array.from({ length: MAX_PENDING_COMPLETIONS - 1 }, () => new Pending(page, null));
    expect(admits(page)).toBe(true);
    held.push(new Pending(page, null));
    expect(admits(page)).toBe(false);
    expect(admits(other)).toBe(true);
    held.pop()?.release();
    expect(admits(page)).toBe(true);
    held.push(new Pending(page, null));
    expect(admits(page)).toBe(false); // the count survives a release
    for (const p of held.splice(0)) {
      p.release();
    }
    expect(admits(page)).toBe(true);
    expect(waiting().has(page)).toBe(false);
  });
});
