// The PDF editor's actions for the OMZ toolbar. Plain data so the rules (what a viewer gets, what moves under More
// on a phone) are tested without the engine.
import type { ToolbarAction } from "../shared/types";

/** EmbedPDF tool ids behind the three annotation tools. */
export const TOOLS = { highlight: "highlight", ink: "ink", note: "textComment" } as const;
export type ToolKey = keyof typeof TOOLS;

/** The fixed palette (works on light pages in both themes; highlights blend over the text). */
export const PALETTE = [
  { id: "yellow", label: "Yellow", color: "#f2c94c" },
  { id: "green", label: "Green", color: "#6fcf97" },
  { id: "blue", label: "Blue", color: "#7ea4de" },
  { id: "red", label: "Red", color: "#e5776c" },
  { id: "black", label: "Black", color: "#1d1c1a" },
] as const;
export type ColorId = (typeof PALETTE)[number]["id"];

export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export interface ToolbarState {
  readOnly: boolean;
  compact: boolean;
  /** 1-based. */
  page: number;
  pages: number;
  /** Current zoom, 1 = 100 %. */
  zoom: number;
  /** How the zoom was chosen: a fit, or a level. */
  fit: "fit-width" | "fit-page" | null;
  /** The active annotation tool, null when pointing and selecting. */
  tool: ToolKey | null;
  color: ColorId;
  /** An annotation is selected. */
  selected: boolean;
  searching: boolean;
}

export interface ToolbarHandlers {
  goToPage(page: number): void;
  zoomTo(level: number | "fit-width" | "fit-page"): void;
  zoomBy(step: 1 | -1): void;
  toggleSearch(): void;
  setTool(tool: ToolKey | null): void;
  setColor(color: ColorId): void;
  deleteSelected(): void;
  rotate(): void;
}

/** Up to this many pages the page menu lists each one; longer files list every tenth and the current one. */
const LISTED = 40;

/** The frame shows a menu's active choice on its button, so the current page is always a choice ("3 / 14"). */
function pageMenu(state: ToolbarState, go: (page: number) => void): ToolbarAction[] {
  const step = state.pages > LISTED ? 10 : 1;
  const pages = new Set<number>([1, state.page, state.pages]);
  for (let page = step; page <= state.pages; page += step) pages.add(page);
  return [...pages]
    .toSorted((a, b) => a - b)
    .map((page) => ({ id: `page-${page}`, label: `${page} / ${state.pages}`, active: page === state.page, run: () => go(page) }));
}

/** Zoom choices; one is always active so the button names the zoom (a level, else the fit in use). */
function zoomMenu(state: ToolbarState, on: ToolbarHandlers): ToolbarAction[] {
  const level = ZOOM_STEPS.find((one) => Math.abs(state.zoom - one) < 0.005);
  const fit = level === undefined ? (state.fit ?? "fit-width") : null;
  return [
    { id: "zoom-in", label: "Zoom in", run: () => on.zoomBy(1) },
    { id: "zoom-out", label: "Zoom out", run: () => on.zoomBy(-1) },
    { id: "fit-width", label: "Fit width", active: fit === "fit-width", run: () => on.zoomTo("fit-width") },
    { id: "fit-page", label: "Fit page", active: fit === "fit-page", run: () => on.zoomTo("fit-page") },
    // A phone pinches to zoom; its menu keeps the four that matter.
    ...(state.compact ? [] : ZOOM_STEPS.map((one) => ({ id: `zoom-${one * 100}`, label: `${one * 100}%`, active: one === level, run: () => on.zoomTo(one) }))),
  ];
}

export function buildToolbar(state: ToolbarState, on: ToolbarHandlers): ToolbarAction[] {
  const actions: ToolbarAction[] = [
    { id: "page-previous", label: "Previous page", icon: "chevronLeft", group: "page", secondary: state.compact, disabled: state.page <= 1, run: () => on.goToPage(state.page - 1) },
    { id: "page", label: "Page", group: "page", menu: pageMenu(state, on.goToPage) },
    { id: "page-next", label: "Next page", icon: "chevronRight", group: "page", secondary: state.compact, disabled: state.page >= state.pages, run: () => on.goToPage(state.page + 1) },
    { id: "zoom", label: "Zoom", group: "view", secondary: state.compact, menu: zoomMenu(state, on) },
    { id: "search", label: "Search", icon: "search", group: "view", active: state.searching, run: on.toggleSearch },
  ];
  if (!state.readOnly) {
    const tool = (key: ToolKey, label: string, icon?: ToolbarAction["icon"]): ToolbarAction => ({
      id: `tool-${key}`,
      label,
      ...(icon ? { icon } : {}),
      group: "annotate",
      active: state.tool === key,
      run: () => on.setTool(state.tool === key ? null : key),
    });
    actions.push(
      { id: "tool-select", label: "Select", group: "annotate", active: state.tool === null, run: () => on.setTool(null) },
      tool("highlight", "Highlight"),
      tool("ink", "Draw", "pencil"),
      tool("note", "Note"),
      {
        id: "color",
        label: "Colour",
        group: "annotate",
        secondary: state.compact,
        menu: PALETTE.map((one) => ({ id: `color-${one.id}`, label: one.label, active: state.color === one.id, run: () => on.setColor(one.id) })),
      },
      { id: "delete", label: "Delete annotation", icon: "trash", group: "annotate", disabled: !state.selected, run: on.deleteSelected },
    );
  }
  actions.push({ id: "rotate", label: "Rotate", group: "more", secondary: true, run: on.rotate });
  return actions;
}
