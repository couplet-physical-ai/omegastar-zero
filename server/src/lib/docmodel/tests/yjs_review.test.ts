// Check `readY(writeY(edit(d))) == edit(d)` across generated documents and every block op.
// Full-page writes must also hold. y-tiptap accepts each resulting Yjs state unchanged.
import { describe, setDefaultTimeout, test } from "bun:test";
import * as fc from "fast-check";
import type { Json } from "../json.ts";
import * as harness from "./yjs_review/harness.ts";
import { acceptStates, cases, interopCase } from "./yjs_review/mod.ts";
import * as regress from "./yjs_review/regress.ts";
import * as regressBudget from "./yjs_review/regress_budget.ts";
import * as regressDeep from "./yjs_review/regress_deep.ts";
import * as regressHolder from "./yjs_review/regress_holder.ts";
import * as regressIds from "./yjs_review/regress_ids.ts";
import * as restructure from "./yjs_review/restructure.ts";
import * as unread from "./yjs_review/unread.ts";

export { acceptStates, cases, interopCase, keptCase, stateCase } from "./yjs_review/mod.ts";

// Generated pages, 250 000-node pages and 192-case properties take minutes in a debug run, as in Rust.
setDefaultTimeout(3_600_000);

const U64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });

describe("tests", () => {
  test("edits_read_back_as_the_model", async () => {
    await fc.assert(
      fc.property(U64, fc.integer({ min: 0, max: harness.EDITS.length - 1 }), (seed, edit) => {
        harness.run(seed, edit);
      }),
      { numRuns: cases(192) },
    );
  });

  test("unread_content_survives_every_edit", async () => {
    await fc.assert(
      fc.property(U64, fc.integer({ min: 0, max: unread.EDITS - 1 }), (seed, edit) => {
        unread.run(seed, edit);
      }),
      { numRuns: cases(192) },
    );
  });

  test("y_tiptap_accepts_every_generated_state", () => {
    const n = BigInt(cases(240));
    const states: [string, Json][] = regress.interopStates();
    for (let seed = 0n; seed < n; seed++) {
      const edit = Number(seed % BigInt(harness.EDITS.length));
      const c = harness.run(BigInt.asUintN(64, seed * 7919n + 13n), edit);
      if (c !== undefined) states.push([`gen-${seed}-${harness.EDITS[edit]}`, interopCase(c.y, c.frag)]);
    }
    acceptStates("accept", states);
  });
});

regress.registerTests();
regressBudget.registerTests();
regressDeep.registerTests();
regressHolder.registerTests();
regressIds.registerTests();
restructure.registerTests();
