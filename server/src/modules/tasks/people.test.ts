// Port of the tests in crates/omz-tasks/src/people.rs.

import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import {
  count,
  inactive,
  isInactive,
  type Known,
  type Person,
  type Step,
  steps,
  type Synced,
  syncedDefault,
} from "./people.ts";

const ADA = "00000000-0000-0000-0000-000000000ada";

function person(name: string, active: boolean): Person {
  return { id: ADA, email: "ada@example.com", name, active };
}

function known(name: string, active: boolean): Known {
  return { person_id: ADA, user_id: "kAda", email: "ada@example.com", name, active };
}

describe("people", () => {
  test("only the inactive refusal reads as inactive", () => {
    expect(isInactive(inactive())).toBe(true);
    expect(isInactive(OmzError.unauthorized())).toBe(false);
    expect(isInactive(OmzError.notFound("person"))).toBe(false);
  });

  test("steps follow people", () => {
    const cases: [Person | null, Known | null, Step[]][] = [
      [person("Ada", true), null, [{ kind: "Create" }]],
      [person("Ada", false), null, []],
      [person("Ada", true), known("Ada", true), []],
      [person("Ada L", true), known("Ada", true), [{ kind: "Update", reactivate: false }]],
      [person("Ada L", true), known("Ada", false), [{ kind: "Update", reactivate: true }]],
      [person("Ada", true), known("Ada", false), [{ kind: "Reactivate" }]],
      [person("Ada L", false), known("Ada", true), [{ kind: "Deactivate" }]],
      [person("Ada", false), known("Ada", false), []],
      [null, known("Ada", true), [{ kind: "Deactivate" }]],
      [null, known("Ada", false), []],
      [null, null, []],
    ];
    for (const [who, was, expected] of cases) {
      expect(steps(who, was), `${JSON.stringify(who)} ${JSON.stringify(was)}`).toEqual(expected);
    }
    const moved = person("Ada", true);
    moved.email = "ada@new.example";
    expect(steps(moved, known("Ada", true))).toEqual([{ kind: "Update", reactivate: false }]);
  });

  test("counts add up", () => {
    const synced = syncedDefault();
    const all: Step[] = [
      { kind: "Create" },
      { kind: "Update", reactivate: true },
      { kind: "Deactivate" },
      { kind: "Reactivate" },
      { kind: "Reactivate" },
    ];
    for (const step of all) {
      count(synced, step);
    }
    const expected: Synced = { created: 1, updated: 1, deactivated: 1, reactivated: 2, failed: 0 };
    expect(synced).toEqual(expected);
  });
});
