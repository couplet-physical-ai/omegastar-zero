// `rebaseOnto` / `rebaseRead`: stale whole-page writes applied onto the live page (README "Stale whole-page
// writes (rebase)"). Hand cases per rule, the pinned rules, generated edit sets, y-tiptap acceptance, the cost bound.
import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { MarkdownOpts, fromMarkdownOnto, toMarkdownWith } from "../index.ts";
import * as json from "../json.ts";
import * as node from "./interop/node.ts";
import { edited } from "./rebase/edits.ts";
import * as hand from "./rebase/hand.ts";
import { conflictDebug, rebase } from "./rebase/hand.ts";
import * as moves from "./rebase/moves.ts";
import * as pinned from "./rebase/pinned.ts";
import * as prop from "./rebase/prop.ts";
import * as scale from "./rebase/scale.ts";
import * as unread from "./rebase/unread.ts";

/** Cases per property run (`DOCMODEL_CASES` raises it for a long run). */
function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  if (v === undefined || !/^\+?\d+$/.test(v)) return dflt;
  const n = Number(v);
  return n <= 0xffffffff ? n : dflt;
}

/** proptest's `any::<u64>()`. */
const U64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });

/** A generous per-test bound for the generated runs (bun's default is 5 s). */
const LONG = 1_800_000;

/** Pinned 3 for markdown: mine read back from the agent's markdown, onto an unchanged page, is that merge itself. */
function markdownTwoWay(seed: bigint): void {
  const c = prop.caseOf(seed, 4);
  const mine = edited(c.base, c.agent.ops);
  const md = toMarkdownWith(mine, { ...MarkdownOpts.default(), blockIds: true });
  const merged = fromMarkdownOnto(c.base, md);
  const r = rebase(c.base, merged, c.base);
  if ("ok" in r) {
    if (r.ok.eq(merged)) return;
    throw new Error(`${json.stringify(r.ok.toJson())} != ${json.stringify(merged.toJson())}`);
  }
  throw new Error(conflictDebug(r.err));
}

/** `prop_assert!(false, "seed {seed}: {e}")` around a check that throws its `Err`. */
function seeded(check: (seed: bigint) => unknown): (seed: bigint) => void {
  return (seed) => {
    try {
      check(seed);
    } catch (e) {
      throw new Error(`seed ${seed}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  };
}

describe("tests", () => {
  test(
    "disjoint_edit_sets_rebase_to_the_model",
    async () => {
      await fc.assert(fc.property(U64, seeded(prop.disjoint)), { numRuns: cases(128) });
    },
    LONG,
  );

  test(
    "overlapping_edit_sets_name_exactly_the_overlap",
    async () => {
      await fc.assert(fc.property(U64, seeded(prop.overlap)), { numRuns: cases(128) });
    },
    LONG,
  );

  test(
    "markdown_mine_rebases_onto_a_typed_page",
    async () => {
      await fc.assert(fc.property(U64, seeded(prop.markdownOntoTyped)), { numRuns: cases(128) });
    },
    LONG,
  );

  test(
    "markdown_mine_onto_an_unchanged_page_is_the_two_way_merge",
    async () => {
      await fc.assert(fc.property(U64, seeded(markdownTwoWay)), { numRuns: cases(128) });
    },
    LONG,
  );

  test(
    "generator_covers_every_edit_and_conflict_kind",
    () => {
      prop.coverage(64);
    },
    LONG,
  );

  /** Every Yjs state a rebase wrote (generated disjoint cases) is taken unchanged by y-tiptap. */
  test(
    "y_tiptap_accepts_rebased_states",
    () => {
      const work = node.workdir();
      if (work === undefined) return;
      const dir = node.batchDir("rebase-accept");
      let n = 0;
      for (let seed = 0n; seed < BigInt(cases(96)); seed++) {
        const c = prop.disjoint(BigInt.asUintN(64, seed * 7919n + 11n));
        writeFileSync(join(dir, `rebase-${seed}.rust.json`), JSON.stringify(c.page.case()));
        n += 1;
      }
      const out = node.run(work, "accept", dir, 600);
      const report = out.stdout.toString("utf8");
      expect(out.status, `y-tiptap refused or altered a rebased state:\n${report}\n${out.stderr.toString("utf8")}`).toBe(
        0,
      );
      const parsed = JSON.parse(report) as json.JsonObject;
      expect(json.get(parsed, "checked")).toBe(n);
      console.error(`y-tiptap accepted ${n} rebased Yjs states`);
      if (existsSync(dir)) rmSync(dir, { recursive: true });
    },
    LONG,
  );
});

describe("hand", hand.tests);
describe("moves", moves.tests);
describe("pinned", pinned.tests);
describe("scale", scale.tests);
describe("unread", unread.tests);
