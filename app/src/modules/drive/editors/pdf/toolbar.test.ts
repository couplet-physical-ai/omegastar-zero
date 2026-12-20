import { describe, expect, it, vi } from "vitest";

import { buildToolbar, type ToolbarHandlers, type ToolbarState } from "./toolbar";

const state = (over: Partial<ToolbarState> = {}): ToolbarState => ({
  readOnly: false,
  compact: false,
  page: 2,
  pages: 14,
  zoom: 1,
  fit: null,
  tool: null,
  color: "yellow",
  selected: false,
  searching: false,
  ...over,
});
const handlers = (): ToolbarHandlers => ({
  goToPage: vi.fn(),
  zoomTo: vi.fn(),
  zoomBy: vi.fn(),
  toggleSearch: vi.fn(),
  setTool: vi.fn(),
  setColor: vi.fn(),
  deleteSelected: vi.fn(),
  rotate: vi.fn(),
});
const activeZoom = (over: Partial<ToolbarState>) =>
  buildToolbar(state(over), handlers())
    .find((one) => one.id === "zoom")
    ?.menu?.filter((one) => one.active)
    .map((one) => one.label);
const ids = (list: ReturnType<typeof buildToolbar>) => list.map((one) => one.id);

describe("PDF toolbar", () => {
  it("gives a viewer page, zoom, search and rotate, and no annotation tools", () => {
    const list = buildToolbar(state({ readOnly: true }), handlers());
    expect(ids(list)).toEqual(["page-previous", "page", "page-next", "zoom", "search", "rotate"]);
    expect(ids(list).some((id) => id.startsWith("tool-") || id === "delete" || id === "color")).toBe(false);
  });

  it("gives an editor highlight, draw, note, colour and delete", () => {
    const list = buildToolbar(state(), handlers());
    expect(ids(list)).toEqual(expect.arrayContaining(["tool-select", "tool-highlight", "tool-ink", "tool-note", "color", "delete"]));
    expect(list.find((one) => one.id === "delete")?.disabled).toBe(true);
    expect(buildToolbar(state({ selected: true }), handlers()).find((one) => one.id === "delete")?.disabled).toBe(false);
  });

  it("keeps the annotation tools on a phone and moves the rest under More", () => {
    const list = buildToolbar(state({ compact: true }), handlers());
    const shown = list.filter((one) => !one.secondary).map((one) => one.id);
    expect(shown).toEqual(["page", "search", "tool-select", "tool-highlight", "tool-ink", "tool-note", "delete"]);
    expect(list.filter((one) => one.secondary).map((one) => one.id)).toEqual(["page-previous", "page-next", "zoom", "color", "rotate"]);
  });

  it("toggles a tool and marks the active one", () => {
    const on = handlers();
    const list = buildToolbar(state({ tool: "ink" }), on);
    expect(list.find((one) => one.id === "tool-ink")?.active).toBe(true);
    list.find((one) => one.id === "tool-ink")?.run?.();
    expect(on.setTool).toHaveBeenCalledWith(null);
    list.find((one) => one.id === "tool-highlight")?.run?.();
    expect(on.setTool).toHaveBeenCalledWith("highlight");
  });

  it("lists every page of a short file, every tenth of a long one, and always the current page", () => {
    const short = buildToolbar(state(), handlers()).find((one) => one.id === "page")?.menu ?? [];
    expect(short).toHaveLength(14);
    expect(short.find((one) => one.active)?.label).toBe("2 / 14");
    const long = buildToolbar(state({ pages: 85, page: 37 }), handlers()).find((one) => one.id === "page")?.menu ?? [];
    expect(long.map((one) => one.label)).toEqual(["1 / 85", "10 / 85", "20 / 85", "30 / 85", "37 / 85", "40 / 85", "50 / 85", "60 / 85", "70 / 85", "80 / 85", "85 / 85"]);
    expect(long.filter((one) => one.active).map((one) => one.label)).toEqual(["37 / 85"]);
  });

  it("always names the zoom in use", () => {
    expect(activeZoom({ zoom: 1.5 })).toEqual(["150%"]);
    expect(activeZoom({ zoom: 0.87, fit: "fit-width" })).toEqual(["Fit width"]);
    expect(activeZoom({ zoom: 0.62, fit: "fit-page" })).toEqual(["Fit page"]);
    expect(activeZoom({ zoom: 0.93, fit: null })).toEqual(["Fit width"]);
    const phone = buildToolbar(state({ compact: true }), handlers()).find((one) => one.id === "zoom")?.menu?.map((one) => one.label);
    expect(phone).toEqual(["Zoom in", "Zoom out", "Fit width", "Fit page"]);
  });

  it("disables the arrows at the ends", () => {
    const first = buildToolbar(state({ page: 1 }), handlers());
    expect(first.find((one) => one.id === "page-previous")?.disabled).toBe(true);
    const last = buildToolbar(state({ page: 14 }), handlers());
    expect(last.find((one) => one.id === "page-next")?.disabled).toBe(true);
  });
});
