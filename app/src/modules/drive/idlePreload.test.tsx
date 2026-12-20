// @vitest-environment happy-dom
// Once a folder's list has painted, the code of the editors its files open in loads while the browser is idle.
// It loads once per editor, only for the types the list shows, and never a file's content.
// Without requestIdleCallback (Safari, the iPhone app) it loads after a short pause.
// The idle callback and the clock are the test's own.
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../api/client";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { registerEditor } from "./editors";
import { IDLE_FALLBACK_MS, whenIdle } from "./idle";
import DrivePage from "./index";
import { DriveMock, ME_ID } from "./mock";
import { paths } from "./routes";

// React schedules its own renders here: each step waits on the DOM or on the test's idle callback.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

const ME = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };

/** Resolves once `check` holds for the page, looked at on every change of the DOM. */
function whenDom(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (check()) return resolve();
    const observer = new MutationObserver(() => {
      if (!check()) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}

const Nothing = () => null;
const OOXML = "application/vnd.openxmlformats-officedocument";

let root: Root | null = null;
let asked: string[] = [];
/** The idle callbacks the page asked for, run when the test says the browser is idle. */
let idle: Map<number, () => void>;
const runIdle = () => {
  const tasks = Array.from(idle.values());
  idle.clear();
  for (const task of tasks) task();
};
/** Opens when the page first asks for an idle callback. */
let idleAsked: Promise<void>;
const removals: (() => void)[] = [];
/** Each fake editor's code loads, by editor. */
const loads = new Map<string, number>();

/** An editor for `types` whose code load is counted. */
function counted(id: string, types: string[]) {
  loads.set(id, 0);
  const chunk = async () => {
    loads.set(id, (loads.get(id) ?? 0) + 1);
    return { default: Nothing };
  };
  removals.push(registerEditor({ id, name: id, types, edits: true, component: Nothing as never, preload: chunk }));
}

const realIdle = window.requestIdleCallback;
const realCancel = window.cancelIdleCallback;

beforeEach(() => {
  asked = [];
  idle = new Map();
  loads.clear();
  let next = 0;
  const held: { open?: () => void } = {};
  idleAsked = new Promise<void>((resolve) => (held.open = resolve));
  window.requestIdleCallback = ((task: IdleRequestCallback) => {
    next += 1;
    held.open?.();
    idle.set(next, () => task({ didTimeout: false, timeRemaining: () => 50 }));
    return next;
  }) as typeof window.requestIdleCallback;
  window.cancelIdleCallback = (id: number) => void idle.delete(id);
  const mock = new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") });
  const transport = mock.transport();
  useTransport({
    ...transport,
    request: async (method, path, headers, body) => {
      asked.push(`${method} ${path.split("?")[0] ?? path}`);
      return transport.request(method, path, headers, body);
    },
  });
  counted("idle-docx", [".docx", `${OOXML}.wordprocessingml.document`]);
  counted("idle-xlsx", [".xlsx", `${OOXML}.spreadsheetml.sheet`]);
  counted("idle-pptx", [".pptx", `${OOXML}.presentationml.presentation`]);
  counted("idle-pdf", [".pdf", "application/pdf"]);
  // No file in the folder is one of these.
  counted("idle-odt", [".odt"]);
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  while (removals.length) removals.pop()?.();
  window.requestIdleCallback = realIdle;
  window.cancelIdleCallback = realCancel;
  vi.useRealTimers();
});

const rowShown = (name: string) => [...document.querySelectorAll(".drive-namecell__link")].some((link) => link.textContent === name);

describe("a folder's list, once painted", () => {
  it("loads the code of the editors its files open in when the browser is idle, once each, and no file's content", async () => {
    window.history.replaceState(null, "", paths.mine());
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    root.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={ME} onSignOut={async () => undefined}>
            <DrivePage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    );
    await whenDom(() => rowShown("Proposal draft.docx") && rowShown("Quarterly review.pptx"));
    // Painted, then waiting for the browser to be idle: nothing loads yet.
    await idleAsked;
    expect([...loads.values()].every((count) => count === 0)).toBe(true);

    runIdle();
    expect(Object.fromEntries(loads)).toEqual({ "idle-docx": 1, "idle-xlsx": 1, "idle-pptx": 1, "idle-pdf": 1, "idle-odt": 0 });
    expect(asked.filter((request) => request.endsWith("/content") || request.endsWith("/live/base"))).toEqual([]);
  });

  it("waits for idle where the browser has it, and for a short pause where it has none", () => {
    const task = vi.fn();
    const cancel = whenIdle(task);
    expect(task).not.toHaveBeenCalled();
    runIdle();
    expect(task).toHaveBeenCalledTimes(1);
    cancel();

    vi.useFakeTimers();
    window.requestIdleCallback = undefined as unknown as typeof window.requestIdleCallback;
    const later = vi.fn();
    whenIdle(later);
    vi.advanceTimersByTime(IDLE_FALLBACK_MS - 1);
    expect(later).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(later).toHaveBeenCalledTimes(1);

    // A list that goes before then loads nothing.
    const dropped = vi.fn();
    whenIdle(dropped)();
    vi.advanceTimersByTime(IDLE_FALLBACK_MS);
    expect(dropped).not.toHaveBeenCalled();
  });
});
