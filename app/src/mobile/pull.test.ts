// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { PULL_THRESHOLD, pullDistance, REFRESH_EVENT, type RefreshDetail, requestRefresh } from "./pull";

describe("pullDistance", () => {
  it("follows the finger to the threshold, then resists up to a cap", () => {
    expect(pullDistance(-10)).toBe(0);
    expect(pullDistance(0)).toBe(0);
    expect(pullDistance(30)).toBe(30);
    expect(pullDistance(PULL_THRESHOLD)).toBe(PULL_THRESHOLD);
    expect(pullDistance(PULL_THRESHOLD + 30)).toBe(PULL_THRESHOLD + 10);
    expect(pullDistance(1000)).toBe(96);
  });
});

describe("requestRefresh", () => {
  it("waits for every page that answered, even one that fails", async () => {
    const target = new EventTarget();
    const done: string[] = [];
    target.addEventListener(REFRESH_EVENT, (event) => {
      const { wait } = (event as CustomEvent<RefreshDetail>).detail;
      wait(new Promise((resolve) => setTimeout(() => resolve(done.push("slow")), 20)));
      wait(Promise.reject(new Error("offline")));
    });
    await requestRefresh(target);
    expect(done).toEqual(["slow"]);
  });

  it("settles at once when nobody listens", async () => {
    await expect(requestRefresh(new EventTarget())).resolves.toBeUndefined();
  });
});
