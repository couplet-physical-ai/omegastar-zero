import { describe, expect, it } from "vitest";

import { asSetupState, overallProgress, screenFor, type SetupStep, stalledOn } from "./state";

const step = (id: string, status: SetupStep["status"], progress: number, parent?: string): SetupStep => ({
  id,
  label: id,
  status,
  progress,
  parent,
});

describe("overallProgress", () => {
  it("averages top-level steps and counts done steps as complete", () => {
    expect(
      overallProgress([step("a", "done", 0), step("b", "running", 50), step("c", "pending", 0), step("b1", "running", 10, "b")]),
    ).toBe(50);
  });

  it("clamps odd progress values", () => {
    expect(overallProgress([step("a", "running", 250), step("b", "running", -5)])).toBe(50);
    expect(overallProgress([step("a", "running", Number.NaN)])).toBe(0);
  });

  it("is zero with no steps", () => {
    expect(overallProgress([])).toBe(0);
  });
});

describe("screenFor", () => {
  it.each([
    [{ needs: "database", done: false }, "database"],
    [{ needs: "admin", done: false }, "admin"],
    [{ needs: null, done: false }, "working"],
    [{ needs: null, done: true }, "done"],
    [{ needs: "admin", done: true }, "done"],
  ] as const)("%j → %s", (partial, screen) => {
    expect(screenFor({ phase: "", steps: [], ...partial })).toBe(screen);
  });
});

describe("asSetupState", () => {
  it("keeps well-formed states and fills a missing phase and needs", () => {
    expect(asSetupState({ steps: [], done: false })).toEqual({ phase: "", steps: [], needs: null, done: false });
  });

  it.each([null, "text", { steps: "x", done: false }, { steps: [] }])("rejects %j", (data) => {
    expect(asSetupState(data)).toBeNull();
  });
});

describe("stalledOn", () => {
  it("names the first failed step once nothing runs", () => {
    expect(stalledOn([step("images", "failed", 0), step("database", "done", 0), step("keycloak", "pending", 0)])?.id).toBe("images");
  });

  it("is quiet while a step still runs or nothing failed", () => {
    expect(stalledOn([step("images", "failed", 0), step("zulip", "running", 0)])).toBeNull();
    expect(stalledOn([step("images", "done", 0), step("keycloak", "pending", 0)])).toBeNull();
  });
});
