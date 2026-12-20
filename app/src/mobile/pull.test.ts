// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { fakeApi, render, settle, unmount } from "../ui/form/testing";
import { PULL_THRESHOLD, PullToRefresh, pullDistance, REFRESH_EVENT, type RefreshDetail, requestRefresh } from "./pull";

/** Sends a touch event of `type` to `target` with one finger at `y`, or none. */
async function touch(target: EventTarget, type: string, y?: number) {
  await act(async () => {
    const event = new Event(type);
    Object.defineProperty(event, "touches", { value: y === undefined ? [] : [{ clientY: y }] });
    target.dispatchEvent(event);
  });
}

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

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

describe("PullToRefresh", () => {
  it("reads the platform layout again on a pull, so new plugins and pages show without a reload", async () => {
    const calls = fakeApi(() => undefined);
    const pages: string[] = [];
    const listen = () => pages.push("refresh");
    window.addEventListener(REFRESH_EVENT, listen);
    const host = await render(createElement(PullToRefresh));
    await touch(host, "touchstart", 0);
    await touch(host, "touchmove", PULL_THRESHOLD * 3);
    await touch(host, "touchend");
    await settle();
    window.removeEventListener(REFRESH_EVENT, listen);
    expect(pages).toEqual(["refresh"]);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain("GET /api/v1/platform/layout");
  });
});
