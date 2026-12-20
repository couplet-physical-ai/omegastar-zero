import { describe, expect, test } from "bun:test";

import { F64, jsonText } from "../../../core/index.ts";
import { errorBody } from "../error.ts";
import { keepRules, moves, same, uniqueRefusal, valueEq } from "./records.ts";
import { type ApiSpec, deserializeTransition, type FieldKind, parseApiSpec, type Transition } from "./spec.ts";

function rule(): Transition {
  const parsed = deserializeTransition({
    initial: ["draft"],
    allowed: { draft: ["sent"], sent: ["done", "draft"], done: [] },
  });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
}

function code(run: () => void): [string, string] {
  try {
    run();
  } catch (error) {
    const body = errorBody(error).error;
    return [body.code, body.message];
  }
  throw new Error("expected an error");
}

function spec(): ApiSpec {
  return parseApiSpec({
    title: "T",
    fields: {
      code: { type: "string", sequence: { format: "C-{n}" } },
      part: { type: "string" },
      state: { type: "enum", values: ["draft", "sent"] },
      note: { type: "text" },
    },
    rules: { immutable: ["part"], transitions: { state: { allowed: { draft: ["sent"] } } } },
  });
}

type Kept = { ok: unknown } | { err: [string, string] };

function keep(stored: unknown, patch: Record<string, unknown>): Kept {
  const copy = structuredClone(patch);
  try {
    keepRules(spec(), stored, copy);
    return { ok: copy };
  } catch (error) {
    const body = errorBody(error).error;
    return { err: [body.code, body.message] };
  }
}

function errCode(kept: Kept): string {
  if (!("err" in kept)) throw new Error("expected an error");
  return kept.err[0];
}

function violation(constraint: string): Error {
  return Object.assign(new Error("duplicate key"), { name: "PostgresError", code: "23505", constraint_name: constraint });
}

describe("records", () => {
  test("transitions_follow_allowed_moves", () => {
    const allowed: [string | undefined, string | undefined][] = [
      [undefined, undefined],
      [undefined, "draft"],
      ["draft", "sent"],
      ["sent", "sent"],
      ["sent", "draft"],
    ];
    for (const [from, to] of allowed) {
      expect(() => moves("s", rule(), from, to)).not.toThrow();
    }
    const refusals: [string | undefined, string | undefined, string][] = [
      [undefined, "sent", "s cannot start as sent (it starts as draft)"],
      ["draft", undefined, "s cannot be cleared"],
      ["draft", "done", "s cannot move from draft to done (allowed: sent)"],
      ["done", "draft", "s cannot move from done: done is final"],
    ];
    for (const [from, to, message] of refusals) {
      expect(code(() => moves("s", rule(), from, to))).toEqual(["invalid_transition", message]);
    }
    const open: Transition = { initial: [], allowed: {} };
    expect(() => moves("s", open, undefined, "x")).not.toThrow();
    expect(code(() => moves("s", open, "x", "y"))[1]).toBe("s cannot move from x: x is final");
  });

  test("datetimes_compare_as_instants", () => {
    const kind: FieldKind = { type: "datetime" };
    expect(same(kind, "2026-01-01T02:00:00+02:00", "2026-01-01T00:00:00Z")).toBe(true);
    expect(same(kind, "2026-01-01T02:00:00Z", "2026-01-01T00:00:00Z")).toBe(false);
    expect(same({ type: "person" }, "a", "b")).toBe(false);
    expect(same({ type: "json" }, [1], [1])).toBe(true);
  });

  test("stored_rules_hold_on_patches", () => {
    const stored = { code: "C-1", part: "P", state: "draft", note: null };
    expect(keep(stored, { code: "C-1", note: "x" })).toEqual({ ok: { note: "x" } });
    expect(keep(stored, { part: "P", state: "sent" })).toEqual({ ok: { part: "P", state: "sent" } });
    expect(keep(stored, { code: "C-2" })).toEqual({
      err: ["immutable", 'code cannot change once set (stored "C-1")'],
    });
    expect(keep(stored, { part: "Q" })).toEqual({
      err: ["immutable", 'part cannot change once set (stored "P")'],
    });
    expect(keep(stored, { state: "draft" })).toEqual({ ok: { state: "draft" } });
    expect(errCode(keep(stored, { state: null }))).toBe("invalid_transition");
    const unset = { code: null, part: null, state: "sent" };
    expect(keep(unset, { part: "P" })).toEqual({ ok: { part: "P" } });
    expect(keep(unset, { code: "C-9" })).toEqual({
      err: ["invalid_input", "code: is assigned by the server (sequence); leave it out"],
    });
    expect(errCode(keep(unset, { state: "draft" }))).toBe("invalid_transition");
  });

  // Checks of the TypeScript port itself (no Rust twin).

  test("values compare as serde_json values", () => {
    expect(valueEq(5, 5)).toBe(true);
    expect(valueEq(5, new F64(5))).toBe(false);
    expect(valueEq(new F64(1.5), 1.5)).toBe(true);
    expect(valueEq(JSON.rawJSON("9007199254740993"), JSON.rawJSON("9007199254740993"))).toBe(true);
    expect(valueEq(JSON.rawJSON("9007199254740993"), 9007199254740992)).toBe(false);
    expect(valueEq({ a: [1, null], b: "x" }, { b: "x", a: [1, null] })).toBe(true);
    expect(valueEq({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(valueEq(null, null)).toBe(true);
    expect(same({ type: "datetime" }, null, "x")).toBe(true);
  });

  test("a stored float prints as serde wrote it", () => {
    const stored = { code: null, part: new F64(5), state: "sent" };
    expect(keep(stored, { part: "Q" })).toEqual({
      err: ["immutable", "part cannot change once set (stored 5.0)"],
    });
    expect(jsonText({ n: new F64(1e21) })).toBe('{"n":1e+21}');
  });

  test("unique violations name the rule", () => {
    const named = errorBody(uniqueRefusal("work-orders", violation("x_work_orders__number"))).error;
    expect([named.code, named.message]).toEqual(["conflict", "unique rule number: another record already has these values"]);
    const id = errorBody(uniqueRefusal("work-orders", violation("x_work_orders_pkey"))).error;
    expect(id.message).toBe("a record with this id already exists");
    const other = errorBody(uniqueRefusal("a", Object.assign(new Error("x"), { name: "PostgresError", code: "23503" })));
    expect(other.error.code).toBe("invalid_reference");
  });
});
