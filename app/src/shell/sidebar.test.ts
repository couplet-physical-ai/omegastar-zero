// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { BUILT_IN_LAYOUT, splitNav } from "./nav";
import { draftFor, moreOpen, moveBy, phoneTabs, placeBefore, rememberMoreOpen, sameDraft, togglePinned } from "./sidebar";

const ids = (entries: { id: string }[]) => entries.map((entry) => entry.id);
const nav = ["tasks", "chat", "docs", "meet", "erp", "people", "proxmox"].map((id) => ({ id }));

describe("splitNav with a saved layout", () => {
  it("pins the layout's modules in its order and lists More's first, then the rest in nav order", () => {
    const { primary, more } = splitNav(nav, { pinned: ["people", "chat"], more: ["erp", "tasks"] });
    expect(ids(primary)).toEqual(["people", "chat"]);
    expect(ids(more)).toEqual(["erp", "tasks", "docs", "meet", "proxmox"]);
  });

  it("skips modules the person cannot open, whatever the layout says", () => {
    const { primary, more } = splitNav([{ id: "chat" }, { id: "docs" }], { pinned: ["erp", "chat"], more: ["proxmox", "docs"] });
    expect(ids(primary)).toEqual(["chat"]);
    expect(ids(more)).toEqual(["docs"]);
  });

  it("keeps the v0.2 rule without one", () => {
    expect(ids(splitNav(nav, BUILT_IN_LAYOUT).primary)).toEqual(["tasks", "chat", "docs"]);
  });
});

describe("editing a draft", () => {
  const draft = { pinned: ["tasks", "chat", "docs"], more: ["meet", "erp"] };

  it("moves within a list and stops at its ends", () => {
    expect(moveBy(draft, "chat", -1).pinned).toEqual(["chat", "tasks", "docs"]);
    expect(moveBy(draft, "chat", 1).pinned).toEqual(["tasks", "docs", "chat"]);
    expect(moveBy(draft, "tasks", -1)).toBe(draft);
    expect(moveBy(draft, "erp", 1)).toBe(draft);
    expect(moveBy(draft, "erp", -1).more).toEqual(["erp", "meet"]);
  });

  it("pins at the end of the pinned list and sends to the top of More", () => {
    expect(togglePinned(draft, "erp")).toEqual({ pinned: ["tasks", "chat", "docs", "erp"], more: ["meet"] });
    expect(togglePinned(draft, "chat")).toEqual({ pinned: ["tasks", "docs"], more: ["chat", "meet", "erp"] });
    expect(togglePinned({ pinned: ["chat"], more: [] }, "chat")).toEqual({ pinned: [], more: ["chat"] });
  });

  it("drops before a row or at the end of a list", () => {
    expect(placeBefore(draft, "erp", "pinned", "chat")).toEqual({ pinned: ["tasks", "erp", "chat", "docs"], more: ["meet"] });
    expect(placeBefore(draft, "tasks", "pinned", "docs")).toEqual({ pinned: ["chat", "tasks", "docs"], more: ["meet", "erp"] });
    expect(placeBefore(draft, "tasks", "more", null)).toEqual({ pinned: ["chat", "docs"], more: ["meet", "erp", "tasks"] });
    expect(placeBefore(draft, "chat", "pinned", "chat")).toBe(draft);
  });

  it("starts from what the layout shows and compares by order", () => {
    const start = draftFor(nav, { pinned: ["docs"], more: ["people"] });
    expect(start).toEqual({ pinned: ["docs"], more: ["people", "tasks", "chat", "meet", "erp", "proxmox"] });
    expect(sameDraft(start, { pinned: ["docs"], more: [...start.more] })).toBe(true);
    expect(sameDraft(start, moveBy(start, "chat", 1))).toBe(false);
  });
});

describe("the phone", () => {
  it("puts the first four pinned pages in the tab bar and the rest under More", () => {
    expect(phoneTabs(["a", "b", "c", "d", "e"], ["f"])).toEqual({ bar: ["a", "b", "c", "d"], more: ["e", "f"] });
    expect(phoneTabs(["a"], ["f"])).toEqual({ bar: ["a"], more: ["f"] });
  });
});

describe("the More section's state", () => {
  afterEach(() => localStorage.clear());

  it("is kept per person on this device and starts closed", () => {
    expect(moreOpen("p-1")).toBe(false);
    rememberMoreOpen("p-1", true);
    expect(moreOpen("p-1")).toBe(true);
    expect(moreOpen("p-2")).toBe(false);
    rememberMoreOpen("p-1", false);
    expect(moreOpen("p-1")).toBe(false);
  });
});
