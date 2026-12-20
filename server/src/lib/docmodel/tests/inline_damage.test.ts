// DAMAGED-DROP: Whole-page writes never delete an inline element the read could not show.
// An edited block with a lost placeholder is rejected by `checkUnreadInline` before `writeY`.
// Nothing is written in that case.
import { describe, test } from "bun:test";
import * as fc from "fast-check";
import { parseU32 } from "../rs.ts";
import { TESTS as CASES } from "./inline_damage/cases.ts";
import { TESTS as FIXTURES } from "./inline_damage/fixtures.ts";
import { TESTS as HOSTILE } from "./inline_damage/hostile.ts";
import { debugSeed, run } from "./inline_damage/prop.ts";

/** Cases per property run (`DOCMODEL_CASES` raises it for a long run). */
function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  const n = v === undefined ? undefined : parseU32(v);
  return n ?? dflt;
}

/** No time limit of its own (Rust has none); bounded by the runner's command timeout. */
const LONG = 1_800_000;

/** `any::<u64>()`. */
const u64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });

for (const [name, mod] of [
  ["cases", CASES],
  ["fixtures", FIXTURES],
  ["hostile", HOSTILE],
] as const) {
  describe(name, () => {
    for (const [t, f] of Object.entries(mod)) test(t, f, LONG);
  });
}

describe("prop", () => {
  /** A debug printer for one seed (Rust `#[ignore]`, no assertion): runs only when `DD_SEED` is set. */
  test("debug_seed", () => {
    if (process.env.DD_SEED === undefined) return;
    debugSeed();
  }, LONG);
});

describe("tests", () => {
  test(
    "whole_page_writes_keep_or_refuse_unread_inline",
    async () => {
      await fc.assert(
        fc.property(u64, (seed) => {
          const e = run(seed);
          if (e !== undefined) throw new Error(e);
        }),
        { numRuns: cases(128) },
      );
    },
    LONG,
  );
});
