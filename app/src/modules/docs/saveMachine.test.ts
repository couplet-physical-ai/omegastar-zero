import { describe, expect, it } from "vitest";
import { saveTransition, type SaveMachine } from "./saveMachine";

const clean: SaveMachine = { phase: "clean", version: 4 };

describe("autosave state machine", () => {
  it("saves the latest version and schedules another save when edits arrive in flight", () => {
    const dirty = saveTransition(clean, { type: "edit" });
    const saving = saveTransition(dirty, { type: "start" });
    expect(saveTransition(saving, { type: "success", version: 5, hasNewerDraft: true })).toEqual({ phase: "dirty", version: 5 });
  });

  it("records a version conflict and lets a reader choose which draft to keep", () => {
    const conflicted = saveTransition({ phase: "saving", version: 4 }, { type: "conflict", latestVersion: 7 });
    expect(saveTransition(conflicted, { type: "use-latest" })).toEqual({ phase: "clean", version: 7 });
    expect(saveTransition(conflicted, { type: "keep-mine" })).toEqual({ phase: "dirty", version: 7 });
  });

  it("allows a failed autosave to be retried", () => {
    const failed = saveTransition({ phase: "saving", version: 2 }, { type: "failure" });
    expect(saveTransition(failed, { type: "retry" })).toEqual({ phase: "dirty", version: 2 });
  });
});
