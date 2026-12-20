// @vitest-environment happy-dom
import { act, useLayoutEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { render, unmount } from "../../ui/form/testing";
import { layout, useVirtualRows, visibleRange } from "./virtual";

/** A ResizeObserver the test fires by hand, as a browser does when an element's box changes. */
class FakeObserver {
  static all: FakeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) {
    FakeObserver.all.push(this);
  }
  observe(el: Element) {
    this.targets.add(el);
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  disconnect() {
    this.targets.clear();
  }
  static async fire() {
    await act(async () => {
      for (const ro of FakeObserver.all) {
        const entries = [...ro.targets].map((target) => ({ target }) as unknown as ResizeObserverEntry);
        if (entries.length) ro.callback(entries, ro as unknown as ResizeObserver);
      }
    });
  }
}

const KEYS = Array.from({ length: 9 }, (_, i) => `m:${i + 1}`);
const ESTIMATE = 50;
const estimate = () => ESTIMATE;
/** The rendered height of each row; 0 while the pane is hidden (`display: none`). */
let rowHeight = 0;
let viewHeight = 0;
/** Pixels rendered above and below the viewport; the hook's default (800) holds all nine rows. */
let overscan = 800;
let seen: ReturnType<typeof useVirtualRows> | null = null;
let scroller: HTMLDivElement | null = null;

function Harness() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualRows({ keys: KEYS, estimate, scrollRef, overscan });
  useLayoutEffect(() => {
    seen = virtual;
  });
  const rows = [];
  for (let i = virtual.first; i <= virtual.last; i += 1) {
    rows.push(<div key={KEYS[i]} data-key={KEYS[i]} ref={virtual.measure} className="row" />);
  }
  return (
    <div
      ref={(el) => {
        scrollRef.current = el;
        scroller = el;
        if (el) Object.defineProperty(el, "clientHeight", { configurable: true, get: () => viewHeight });
      }}
      onScroll={virtual.onScroll}
    >
      <div style={{ height: virtual.total }}>{rows}</div>
    </div>
  );
}

const rendered = () => [...document.querySelectorAll<HTMLElement>(".row")].map((el) => el.dataset.key);

async function scrollTo(top: number) {
  const el = scroller;
  if (!el) throw new Error("no scroller");
  el.scrollTop = top;
  await act(async () => el.dispatchEvent(new Event("scroll")));
}

beforeEach(() => {
  FakeObserver.all = [];
  rowHeight = 0;
  viewHeight = 0;
  overscan = 800;
  vi.stubGlobal("ResizeObserver", FakeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const height = this.classList.contains("row") ? rowHeight : viewHeight;
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) } as DOMRect;
  });
});

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  seen = null;
  scroller = null;
});

describe("layout", () => {
  it("adds measured heights and estimates the rows not measured yet", () => {
    expect(layout(["a", "b", "c"], new Map([["b", 80]]), () => 50)).toEqual({ starts: [0, 50, 130], total: 180 });
  });

  it("reaches every row by scrolling once all are measured", () => {
    const { starts, total } = layout(KEYS, new Map(KEYS.map((k) => [k, 70])), estimate);
    expect(total).toBe(9 * 70);
    for (let i = 0; i < KEYS.length; i += 1) {
      const [first, last] = visibleRange(starts, total, starts[i] ?? 0, 70, 0);
      expect(first <= i && i <= last).toBe(true);
    }
  });
});

describe("useVirtualRows in a hidden pane", () => {
  it("never replaces an estimate with a 0 height measured while hidden", async () => {
    await render(<Harness />);
    await FakeObserver.fire();
    expect(seen?.total).toBe(KEYS.length * ESTIMATE);
    expect(seen?.starts).toEqual(KEYS.map((_, i) => i * ESTIMATE));
  });

  it("lays out every row once shown: total is the sum of real heights and each row is reachable by scrolling", async () => {
    await render(<Harness />);
    // Hidden: the pane and every row measure 0. Before the fix every row stored 0 and only the newest stayed.
    await FakeObserver.fire();
    expect(seen?.total).toBe(KEYS.length * ESTIMATE);
    expect(rendered()).toEqual(KEYS);

    // From here on only rows inside the viewport render, so reaching a row means scrolling to it.
    overscan = 0;

    // Shown: rows and the scroller get their real sizes and the observers fire again.
    rowHeight = 64;
    viewHeight = 128;
    await FakeObserver.fire();
    expect(seen?.total).toBe(KEYS.length * 64);
    expect(seen?.starts).toEqual(KEYS.map((_, i) => i * 64));

    for (let i = 0; i < KEYS.length; i += 1) {
      await scrollTo(i * 64);
      expect(rendered()).toContain(KEYS[i]);
    }
    await scrollTo(0);
    expect(rendered()[0]).toBe(KEYS[0]);
  });
});
