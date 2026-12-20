// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { ONE_COLUMN, revealDetail } from "./reveal";

/** A panel with a heading and a field, and a record of how it was scrolled. */
function panel() {
  const host = document.createElement("section");
  host.innerHTML = "<h2>editor</h2><input />";
  document.body.append(host);
  const scrolls: ScrollIntoViewOptions[] = [];
  host.scrollIntoView = (how?: boolean | ScrollIntoViewOptions) => {
    scrolls.push(how as ScrollIntoViewOptions);
  };
  return { host, heading: host.querySelector("h2") as HTMLElement, field: host.querySelector("input") as HTMLElement, scrolls };
}

function screen({ narrow, still = false }: { narrow: boolean; still?: boolean }) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === ONE_COLUMN ? narrow : query.includes("reduce") ? still : false }));
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    run();
    return 0;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("revealDetail", () => {
  it("leaves a two-column layout alone", () => {
    screen({ narrow: false });
    const { host, scrolls } = panel();
    revealDetail(host);
    expect(scrolls).toEqual([]);
    expect(document.activeElement).toBe(document.body);
  });

  it("brings the panel into view on one column and moves the focus to its heading", () => {
    screen({ narrow: true });
    const { host, heading, scrolls } = panel();
    revealDetail(host);
    expect(scrolls).toEqual([{ block: "start", behavior: "smooth" }]);
    expect(document.activeElement).toBe(heading);
    expect(heading.tabIndex).toBe(-1);
  });

  it("jumps without motion when the person asked for less motion", () => {
    screen({ narrow: true, still: true });
    const { host, scrolls } = panel();
    revealDetail(host);
    expect(scrolls).toEqual([{ block: "start", behavior: "auto" }]);
  });

  it("only scrolls a panel that opens on a form, under the screen's own query", () => {
    const queries: string[] = [];
    vi.stubGlobal("matchMedia", (query: string) => {
      queries.push(query);
      return { matches: query === "(max-width: 640px)" };
    });
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
      run();
      return 0;
    });
    const { host, scrolls } = panel();
    revealDetail(host, { oneColumn: "(max-width: 640px)", heading: false });
    expect(queries[0]).toBe("(max-width: 640px)");
    expect(scrolls).toHaveLength(1);
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the focus where a form in the panel put it", () => {
    screen({ narrow: true });
    const { host, field } = panel();
    field.focus();
    revealDetail(host);
    expect(document.activeElement).toBe(field);
  });
});
