import { describe, expect, test } from "bun:test";

import { pascal, rules, typescript } from "./describe.ts";
import type { ApiSpec } from "./spec.ts";
import { parseApiSpec } from "./spec.ts";

function spec(): ApiSpec {
  return parseApiSpec({
    title: "Requests",
    description: "Asks to buy */ parts.",
    fields: {
      code: { type: "string", sequence: { format: "R-{n}" } },
      part: { type: "string", required: true, title: "Part", description: "What to buy" },
      qty: { type: "integer", required: true, default: 1 },
      state: { type: "enum", values: ["draft", "sent"] },
      tags: { type: "array", items: { type: "number" } },
      extra: { type: "json" },
      ok: { type: "boolean" },
    },
    rules: {
      unique: [{ name: "by_part", fields: ["part", "state"] }],
      immutable: ["part"],
      transitions: { state: { initial: ["draft"], allowed: { draft: ["sent"] } } },
      no_delete: true,
    },
  });
}

describe("describe", () => {
  test("names_become_pascal_case", () => {
    expect(pascal("purchase-requests")).toBe("PurchaseRequests");
    expect(pascal("a")).toBe("A");
    expect(pascal("x2-y_z")).toBe("X2YZ");
  });

  test("rules_read_as_words", () => {
    expect(rules(spec())).toBe(
      "unique by_part (part, state); never changes once set: part; " +
        "state starts as draft; state moves only draft → sent; records are never deleted; " +
        "code is assigned by the server as R-{n}",
    );
    const frozen = spec();
    frozen.rules.append_only = true;
    const state = frozen.rules.transitions.state;
    if (state === undefined) throw new Error("state transition missing");
    state.allowed = {};
    state.initial = [];
    expect(rules(frozen)).toContain("state never moves; records are never updated or deleted;");
  });

  test("typescript_has_the_record_its_bodies_and_batch_ops", () => {
    const ts = typescript("buy-list", spec());
    const expected = [
      "/** Requests — Asks to buy * / parts. Rules: unique by_part",
      "export interface BuyList {\n  id: string;",
      "  code: string | null;\n",
      "  /** Part — What to buy */\n  part: string;\n",
      "  qty: number;\n",
      '  state: "draft" | "sent" | null;\n',
      "  tags: Array<number> | null;\n",
      "  extra: unknown | null;\n",
      "  ok: boolean | null;\n",
      "export interface NewBuyList {\n  id?: string;\n  extra?: unknown;\n  ok?: boolean;\n  /** Part — What to buy */\n  part: string;\n  qty?: number;\n",
      'export interface BuyListPatch {\n  extra?: unknown | null;\n  ok?: boolean | null;\n  /** Part — What to buy */\n  part?: string;\n  qty?: number;\n  state?: "draft" | "sent" | null;\n',
      "export interface BuyListPage {\n  items: BuyList[];",
      '| { op: "update"; id: string; patch: BuyListPatch; expect?: Partial<BuyList> }',
    ];
    for (const part of expected) expect(ts).toContain(part);
    const newBody = (ts.split("export interface NewBuyList")[1] ?? "").split("}")[0] ?? "";
    expect(newBody).not.toContain("code");
  });

  // Beyond the Rust test: the whole file, byte for byte.
  test("typescript_text_is_exact", () => {
    const ts = typescript("buy-list", spec());
    expect(ts).toBe(
      "// Generated for the config API buy-list. Do not edit.\n\n" +
        "/** Requests — Asks to buy * / parts. Rules: unique by_part (part, state); never changes once set: part; state starts as draft; state moves only draft → sent; records are never deleted; code is assigned by the server as R-{n}. */\n" +
        "export interface BuyList {\n  id: string;\n  created_at: string;\n  updated_at: string;\n  created_by: string | null;\n  updated_by: string | null;\n" +
        "  code: string | null;\n  extra: unknown | null;\n  ok: boolean | null;\n  /** Part — What to buy */\n  part: string;\n  qty: number;\n" +
        '  state: "draft" | "sent" | null;\n  tags: Array<number> | null;\n}\n\n' +
        "export interface NewBuyList {\n  id?: string;\n  extra?: unknown;\n  ok?: boolean;\n  /** Part — What to buy */\n  part: string;\n  qty?: number;\n" +
        '  state?: "draft" | "sent";\n  tags?: Array<number>;\n}\n\n' +
        "export interface BuyListPatch {\n  extra?: unknown | null;\n  ok?: boolean | null;\n  /** Part — What to buy */\n  part?: string;\n  qty?: number;\n" +
        '  state?: "draft" | "sent" | null;\n  tags?: Array<number> | null;\n}\n\n' +
        "export interface BuyListPage {\n  items: BuyList[];\n  next_cursor: string | null;\n}\n\n" +
        "export type BuyListBatchOp =\n" +
        '  | { op: "create"; data: NewBuyList; ref?: string }\n' +
        '  | { op: "update"; id: string; patch: BuyListPatch; expect?: Partial<BuyList> }\n' +
        '  | { op: "delete"; id: string; expect?: Partial<BuyList> };\n',
    );
  });
});

describe("parity golden", () => {
  test("types.ts of the parity sample matches v0.2.5 byte for byte", async () => {
    const golden = new URL("../../../../../tests/parity/golden/", import.meta.url);
    const sample = (await Bun.file(new URL("config-api-sample.json", golden)).json()) as { slug: string; spec: unknown };
    const want = await Bun.file(new URL("config-api-types.ts", golden)).text();
    expect(typescript(sample.slug, parseApiSpec(sample.spec))).toBe(want);
  });
});
