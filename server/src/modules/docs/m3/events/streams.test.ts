import { describe, expect, test } from "bun:test";

import { newId, uuidFromU128 } from "../../../../core/index.ts";
import { type MpscReceiver, mpsc } from "../../sync.ts";
import type { Seen, Target } from "./filter.ts";
import { deliver, Sub, TOLD_CAP, Told } from "./streams.ts";

const PAGE = uuidFromU128(1n);
const SPACE = uuidFromU128(2n);
const ANA = uuidFromU128(3n);

function sub(): [Sub, MpscReceiver<string>] {
  const [tx, rx] = mpsc<string>(16);
  return [new Sub(ANA, ["person:a"], tx), rx];
}

async function frames(rx: MpscReceiver<string>): Promise<unknown[]> {
  const out: unknown[] = [];
  for (;;) {
    const got = await rx.recvNow();
    if (got === null) {
      break;
    }
    out.push(JSON.parse(got));
  }
  return out;
}

function seen(page: number | null, space: number | null): Seen {
  return { page, space };
}

describe("streams", () => {
  test("told items get one access frame when the level changes or is lost", async () => {
    const [s, rx] = sub();
    const data = '{"type":"page"}';
    const names: Target = { kind: "Names", page: PAGE, space: SPACE };
    deliver(s, names, null, data);
    expect(await frames(rx)).toEqual([]); // never told and sees nothing
    deliver(s, names, seen(1, 1), data);
    expect(await frames(rx)).toEqual([{ type: "page" }]);
    deliver(s, names, seen(3, 1), data);
    expect(await frames(rx)).toEqual([
      { type: "access", page_id: PAGE, space_id: null, my_level: "edit" },
      { type: "page" },
    ]);
    deliver(s, names, seen(null, 1), data);
    expect(await frames(rx)).toEqual([{ type: "access", page_id: PAGE, space_id: null, my_level: null }]);
    deliver(s, names, seen(null, 1), data);
    expect(await frames(rx)).toEqual([]); // a lost page is told once
    deliver(s, names, seen(null, null), data);
    expect(await frames(rx)).toEqual([{ type: "access", page_id: null, space_id: SPACE, my_level: null }]);
  });

  test("a purge reaches only streams told about the page", async () => {
    const [s, rx] = sub();
    const data = '{"op":"deleted"}';
    const purged = (viewers: string[]): Target => ({ kind: "Gone", page: PAGE, space: SPACE, viewers });
    const lost = { type: "access", page_id: PAGE, space_id: null, my_level: null };
    deliver(s, purged(["person:a"]), seen(null, 1), data);
    expect(await frames(rx)).toEqual([]); // never told about it
    s.told().remember(PAGE, 1);
    deliver(s, purged(["person:a"]), seen(null, 1), data);
    expect(await frames(rx)).toEqual([{ op: "deleted" }]);
    s.told().remember(PAGE, 1);
    deliver(s, purged([]), seen(null, 1), data);
    expect(await frames(rx)).toEqual([lost]); // no record of viewers
    s.told().remember(PAGE, 1);
    deliver(s, purged([]), seen(null, 4), data);
    expect(await frames(rx)).toEqual([{ op: "deleted" }]); // a space admin
    s.told().remember(PAGE, 1);
    s.told().remember(SPACE, 1);
    deliver(s, purged(["person:a"]), seen(null, null), data);
    const spaceLost = { type: "access", page_id: null, space_id: SPACE, my_level: null };
    expect(await frames(rx)).toEqual([spaceLost, lost]);
  });

  test("told forgets the oldest past its cap", () => {
    const told = new Told();
    const first = newId();
    told.remember(first, 1);
    for (let i = 0; i < TOLD_CAP; i += 1) {
      told.remember(newId(), 1);
    }
    expect(told.ids().length).toBe(TOLD_CAP);
    expect(told.get(first)).toBeNull();
    told.clear();
    expect(told.ids().length).toBe(0);
  });
});
