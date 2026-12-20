// @vitest-environment happy-dom
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { click, render, unmount } from "./form/testing";
import { splitTabs, type Tab, tabText, Tabs } from "./layout";

describe("splitting a tab strip", () => {
  it("shows every tab when all fit, with no More", () => {
    expect(splitTabs([80, 90, 100], 290, 70, 0, 2)).toEqual({ shown: [0, 1, 2], hidden: [] });
  });

  it("shows the first tabs that fit beside More, in order, and the rest under it", () => {
    // 80 + 2 + 90 = 172 fits in 300 - 70 - 2 = 228; adding 100 would not
    expect(splitTabs([80, 90, 100, 60], 300, 70, 0, 2)).toEqual({ shown: [0, 1], hidden: [2, 3] });
  });

  it("always shows the active tab, dropping the last shown ones to make room", () => {
    expect(splitTabs([80, 90, 100, 40], 300, 70, 3, 2)).toEqual({ shown: [0, 1, 3], hidden: [2] });
    expect(splitTabs([80, 90, 100, 120], 300, 70, 3, 2)).toEqual({ shown: [0, 3], hidden: [1, 2] });
  });

  it("shows a too-wide active tab alone and every other one under More", () => {
    expect(splitTabs([80, 400, 60], 300, 70, 1, 2)).toEqual({ shown: [1], hidden: [0, 2] });
  });

  it("keeps the last tab when a strip sized to its tabs measures their sum, rounded", () => {
    // Two tabs of 57.6 px and a 4 px gap: 119.2 px of tabs in a strip measured at 119 px.
    expect(splitTabs([57.6, 57.6], 119, 60, 0, 4)).toEqual({ shown: [0, 1], hidden: [] });
    expect(splitTabs([57.6, 57.6], 118, 60, 0, 4)).toEqual({ shown: [0], hidden: [1] });
  });

  it("splits without an active tab", () => {
    expect(splitTabs([100, 100, 100], 250, 40, -1)).toEqual({ shown: [0, 1], hidden: [2] });
  });

  it("names a tab in the More menu by its text", () => {
    expect(tabText({ id: "a", label: "Grants" })).toBe("Grants");
    expect(tabText({ id: "a", label: <b>x</b>, text: "Approvals" })).toBe("Approvals");
    expect(tabText({ id: "a", label: <b>x</b> }, " Approvals (3) ")).toBe("Approvals (3)");
    expect(tabText({ id: "calls", label: <b /> })).toBe("calls");
  });
});

/** A ResizeObserver that reports once, at once; the strip's width and each measured tab's width are stubbed below. */
class OnceObserver {
  constructor(private readonly report: () => void) {}
  observe() {
    this.report();
  }
  disconnect() {}
}

const shownTabs = (host: HTMLElement) => [...host.querySelectorAll('[role="tablist"] [role="tab"]')].map((tab) => tab.textContent);

const TABS: Tab[] = ["Keys", "Agent", "Security", "Notifications", "Sidebar"].map((label) => ({ id: label.toLowerCase(), label }));

function Strip({ start = "keys" }: { start?: string }) {
  const [value, setValue] = useState(start);
  return <Tabs tabs={TABS} value={value} onChange={setValue} label="Settings sections" />;
}

describe("the tab strip on a narrow screen", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", OnceObserver);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ui-tabs") ? 320 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const width = this.closest(".ui-tabs__measure-row") ? 100 : this.classList.contains("ui-tabs") ? 320 : 0;
      return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
  });

  afterEach(async () => {
    await unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows the tabs that fit, the rest under More, and never a tab outside the list", async () => {
    const host = await render(<Strip />);
    // 320 wide, More 100: two 100 px tabs fit
    expect(shownTabs(host)).toEqual(["Keys", "Agent"]);
    const more = host.querySelector<HTMLButtonElement>(".ui-tabs__more[aria-haspopup]");
    expect(more?.textContent).toContain("More");
    expect(more?.closest('[role="tablist"]')).toBeNull();
    await click(more);
    expect([...host.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(["Security", "Notifications", "Sidebar"]);
  });

  it("brings a tab picked under More into the strip, selected", async () => {
    const host = await render(<Strip />);
    await click(host.querySelector(".ui-tabs__more[aria-haspopup]"));
    await click([...host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Sidebar") ?? null);
    expect(shownTabs(host)).toEqual(["Keys", "Sidebar"]);
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe("Sidebar");
  });

  it("moves with the arrow keys through every tab, the hidden ones too, and focuses the one it lands on", async () => {
    const host = await render(<Strip start="agent" />);
    const list = host.querySelector('[role="tablist"]');
    await act(async () => {
      list?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe("Security");
    expect(document.activeElement?.textContent).toBe("Security");
    expect(shownTabs(host)).toEqual(["Keys", "Security"]);
  });
});
