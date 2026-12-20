import { afterEach, describe, expect, it, vi } from "vitest";

import { EARLY_MS, startEarly, takeEarly } from "./early";

afterEach(() => vi.restoreAllMocks());

describe("a request started early", () => {
  it("goes to its reader once, so the reader does not ask again", async () => {
    let asked = 0;
    const load = () => {
      asked += 1;
      return Promise.resolve(asked);
    };
    startEarly("k1", load);
    expect(await takeEarly("k1", load)).toBe(1);
    expect(await takeEarly("k1", load)).toBe(2);
    expect(asked).toBe(2);
  });

  it("is asked again when it failed, so a failed early answer is never shown", async () => {
    startEarly("k2", () => Promise.reject(new Error("not ready")));
    expect(await takeEarly("k2", () => Promise.resolve("fresh"))).toBe("fresh");
  });

  it("is still taken while it is out, however long it takes", async () => {
    const out: { answer?: (value: string) => void } = {};
    startEarly("k3", () => new Promise<string>((resolve) => (out.answer = resolve)));
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + EARLY_MS * 10);
    const taken = takeEarly("k3", () => Promise.resolve("asked again"));
    out.answer?.("early");
    expect(await taken).toBe("early");
  });

  it("is dropped once it has been back longer than EARLY_MS", async () => {
    startEarly("k4", () => Promise.resolve("stale"));
    await Promise.resolve();
    await Promise.resolve();
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + EARLY_MS + 1);
    expect(await takeEarly("k4", () => Promise.resolve("fresh"))).toBe("fresh");
  });
});
