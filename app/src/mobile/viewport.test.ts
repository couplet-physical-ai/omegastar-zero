import { describe, expect, it, vi } from "vitest";

import { focusedElement, followVisualViewport, readViewport, takesTyping } from "./viewport";

/** A focused text field, as `document.activeElement` gives it. */
const field = { matches: (selector: string) => selector.includes("textarea") } as unknown as Element;
const typing = { activeElement: field } as unknown as Document;

class FakeViewport extends EventTarget {
  height = 844;
  offsetTop = 0;
  scale = 1;
}

function fakeRoot() {
  const props = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const root = { dataset, style: { setProperty: (name: string, value: string) => void props.set(name, value) } } as unknown as HTMLElement;
  return { props, dataset, root };
}

describe("the visible part of the page", () => {
  it("is the visual viewport, a keyboard when it is well under the tallest seen", () => {
    const viewport = { height: 470.4, offsetTop: 300.2, scale: 1 } as VisualViewport;
    expect(readViewport({ innerHeight: 844, innerWidth: 390, visualViewport: viewport }, 844)).toEqual({ height: 470, top: 300, keyboard: true });
    expect(readViewport({ innerHeight: 844, innerWidth: 390, visualViewport: { ...viewport, height: 800, offsetTop: 0 } }, 844).keyboard).toBe(false);
  });

  it("keeps the normal layout when pinch-zoomed or without a visual viewport", () => {
    const zoomed = { height: 400, offsetTop: 200, scale: 2 } as VisualViewport;
    expect(readViewport({ innerHeight: 844, innerWidth: 390, visualViewport: zoomed }, 844)).toEqual({ height: 844, top: 0, keyboard: false });
    expect(readViewport({ innerHeight: 900, innerWidth: 390, visualViewport: null }, 900)).toEqual({ height: 900, top: 0, keyboard: false });
  });

  it("follows the keyboard opening and closing until stopped", () => {
    const viewport = new FakeViewport();
    const { props, dataset, root } = fakeRoot();
    const view = { innerHeight: 844, innerWidth: 390, visualViewport: viewport, document: typing } as unknown as Window;
    const stop = followVisualViewport(view, root);
    expect([props.get("--vv-height"), props.get("--vv-top"), dataset.keyboard]).toEqual(["844px", "0px", undefined]);
    viewport.height = 470;
    viewport.dispatchEvent(new Event("resize"));
    viewport.offsetTop = 290;
    viewport.dispatchEvent(new Event("scroll"));
    expect([props.get("--vv-height"), props.get("--vv-top"), dataset.keyboard]).toEqual(["470px", "290px", "open"]);
    viewport.height = 844;
    viewport.offsetTop = 0;
    viewport.dispatchEvent(new Event("resize"));
    expect(dataset.keyboard).toBeUndefined();
    stop();
    viewport.height = 470;
    viewport.dispatchEvent(new Event("resize"));
    expect(props.get("--vv-height")).toBe("844px");
  });

  it("also sees a keyboard when the system shrinks the whole window instead", () => {
    const viewport = new FakeViewport();
    const { dataset, root } = fakeRoot();
    const view = { innerHeight: 844, innerWidth: 390, visualViewport: viewport, document: typing } as unknown as { innerHeight: number; innerWidth: number; visualViewport: FakeViewport };
    followVisualViewport(view as unknown as Window, root);
    view.innerHeight = 500;
    viewport.height = 500;
    viewport.dispatchEvent(new Event("resize"));
    expect(dataset.keyboard).toBe("open");
  });

  it("counts the keyboard for a field inside an editor's shadow root, as Drive's sheet editor has", () => {
    const viewport = new FakeViewport();
    const { dataset, root } = fakeRoot();
    const host = { matches: () => false, shadowRoot: { activeElement: field } } as unknown as Element;
    const view = { innerHeight: 844, innerWidth: 390, visualViewport: viewport, document: { activeElement: host } } as unknown as Window;
    followVisualViewport(view, root);
    viewport.height = 500;
    viewport.dispatchEvent(new Event("resize"));
    expect(dataset.keyboard).toBe("open");
    expect(focusedElement({ activeElement: host })).toBe(field);
    expect(focusedElement({ activeElement: field })).toBe(field);
    expect(focusedElement(undefined)).toBeNull();
  });

  it("counts no keyboard while nothing takes typing, as when a computer's window gets shorter", () => {
    const viewport = new FakeViewport();
    const { dataset, root } = fakeRoot();
    const view = { innerHeight: 844, innerWidth: 390, visualViewport: viewport, document: { activeElement: null } } as unknown as Window;
    followVisualViewport(view, root);
    viewport.height = 470;
    viewport.dispatchEvent(new Event("resize"));
    expect(dataset.keyboard).toBeUndefined();
    expect(takesTyping(null)).toBe(false);
  });
});

describe("keeping the focused field in view", () => {
  it("waits until a tap is done before a blur counts, so a sheet does not move under the finger", () => {
    vi.useFakeTimers();
    try {
      const viewport = new FakeViewport();
      const { dataset, root } = fakeRoot();
      const doc = { activeElement: field as Element | null };
      const view = Object.assign(new EventTarget(), { innerHeight: 844, innerWidth: 390, visualViewport: viewport, document: doc });
      const stop = followVisualViewport(view as unknown as Window, root);
      viewport.height = 470;
      viewport.dispatchEvent(new Event("resize"));
      expect(dataset.keyboard).toBe("open");
      // the press on Save blurs the field; the click lands right after, the keyboard is still up
      doc.activeElement = null;
      view.dispatchEvent(new Event("focusout"));
      expect(dataset.keyboard).toBe("open");
      vi.advanceTimersByTime(300);
      expect(dataset.keyboard).toBeUndefined();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
