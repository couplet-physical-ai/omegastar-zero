import { describe, expect, it } from "vitest";

import { canSelfUpdate, countBytes, createDesktopUpdates, NO_BYTES, nextUpdate, type UpdateEvent, type UpdateState } from "./updates";

const found: UpdateState = { phase: "available", version: "0.2.0", notes: "" };

describe("nextUpdate", () => {
  it("goes from checking to up to date or to an available version with trimmed notes", () => {
    const checking = nextUpdate({ phase: "idle" }, { kind: "check" }, NO_BYTES);
    expect(checking).toEqual({ phase: "checking" });
    expect(nextUpdate(checking, { kind: "none" }, NO_BYTES)).toEqual({ phase: "current" });
    expect(nextUpdate(checking, { kind: "found", version: "0.2.0", notes: " Fixes \n" }, NO_BYTES)).toEqual({ phase: "available", version: "0.2.0", notes: "Fixes" });
    expect(nextUpdate(checking, { kind: "found", version: "0.2.0" }, NO_BYTES)).toEqual(found);
  });

  it("counts the download and ends ready to restart", () => {
    const started = nextUpdate(found, { kind: "download" }, NO_BYTES);
    expect(started).toEqual({ phase: "downloading", version: "0.2.0", progress: 0 });
    let tally = countBytes(NO_BYTES, { event: "Started", data: { contentLength: 200 } });
    tally = countBytes(tally, { event: "Progress", data: { chunkLength: 50 } });
    const quarter = nextUpdate(started, { kind: "progress", download: { event: "Progress", data: { chunkLength: 50 } } }, tally);
    expect(quarter).toEqual({ phase: "downloading", version: "0.2.0", progress: 0.25 });
    const done = nextUpdate(quarter, { kind: "progress", download: { event: "Finished" } }, tally);
    expect(done).toEqual({ phase: "downloading", version: "0.2.0", progress: 1 });
    expect(nextUpdate(done, { kind: "installed" }, tally)).toEqual({ phase: "ready", version: "0.2.0" });
  });

  it("shows no percentage without a known size, and never more than all of it", () => {
    const started = nextUpdate(found, { kind: "download" }, NO_BYTES);
    const unknown = countBytes(countBytes(NO_BYTES, { event: "Started", data: {} }), { event: "Progress", data: { chunkLength: 9 } });
    expect(nextUpdate(started, { kind: "progress", download: { event: "Progress", data: { chunkLength: 9 } } }, unknown)).toEqual({ ...started, progress: null });
    const over = { total: 10, done: 15 };
    expect(nextUpdate(started, { kind: "progress", download: { event: "Progress", data: { chunkLength: 5 } } }, over)).toEqual({ ...started, progress: 1 });
  });

  it("ignores download events that come without an update, and reports failures", () => {
    expect(nextUpdate({ phase: "current" }, { kind: "download" }, NO_BYTES)).toEqual({ phase: "current" });
    expect(nextUpdate({ phase: "current" }, { kind: "installed" }, NO_BYTES)).toEqual({ phase: "current" });
    expect(nextUpdate(found, { kind: "progress", download: { event: "Finished" } }, NO_BYTES)).toEqual(found);
    expect(nextUpdate(found, { kind: "error", message: "offline" }, NO_BYTES)).toEqual({ phase: "failed", message: "offline" });
  });
});

describe("countBytes", () => {
  it("starts over at Started, adds chunks and keeps the tally at Finished", () => {
    const started = countBytes({ total: 5, done: 5 }, { event: "Started", data: { contentLength: 100 } });
    expect(started).toEqual({ total: 100, done: 0 });
    expect(countBytes(started, { event: "Finished" })).toBe(started);
  });
});

describe("canSelfUpdate", () => {
  it("is the desktop app only", () => {
    expect(canSelfUpdate(true, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe(true);
    expect(canSelfUpdate(false, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe(false);
    expect(canSelfUpdate(true, "Mozilla/5.0 (Linux; Android 15; Pixel 9)")).toBe(false);
    expect(canSelfUpdate(true, "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe(false);
  });
});

describe("desktop updates", () => {
  type Emit = (event: UpdateEvent) => void;
  function desktop(newer: string | null) {
    const calls: string[] = [];
    const updates = createDesktopUpdates({
      check: async (emit: Emit) => {
        calls.push("check");
        emit({ kind: "check" });
        emit(newer ? { kind: "found", version: newer, notes: "" } : { kind: "none" });
      },
      install: async (emit: Emit) => {
        calls.push("install");
        emit({ kind: "download" });
        emit({ kind: "installed" });
      },
      restart: async () => {
        calls.push("restart");
      },
    });
    return { updates, calls };
  }

  it("Update now checks, installs and restarts in one go", async () => {
    const { updates, calls } = desktop("0.2.5");
    await updates.updateNow();
    expect(calls).toEqual(["check", "install", "restart"]);
    expect(updates.get()).toEqual({ phase: "ready", version: "0.2.5" });
  });

  it("installs what a scheduled check found without asking again, and stops when nothing is newer", async () => {
    const { updates, calls } = desktop("0.2.5");
    await updates.check();
    expect(updates.get().phase).toBe("available");
    await updates.updateNow();
    expect(calls).toEqual(["check", "install", "restart"]);
    await updates.check();
    expect(calls).toHaveLength(3);
    const none = desktop(null);
    await none.updates.updateNow();
    expect(none.calls).toEqual(["check"]);
    expect(none.updates.get().phase).toBe("current");
  });
});
