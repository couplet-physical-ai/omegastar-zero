// @vitest-environment happy-dom
// A file's direct link (/drive/items/<id>) starts opening the file with the page's readiness probe.
// Its read, its editor's code, its content and its room are asked for while the probe is out, and the file view
// takes them over. Nothing is asked twice. A file or a folder opened from inside Drive is read by its own screen
// alone.
// Every wait is a latch (the transport, the editor's code, the DOM), never a timer.
import { lazy } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../../../../api/client";
import type { SocketHandlers } from "../../../../live/socket";
import { RouterProvider } from "../../../../shell/router";
import { SessionProvider } from "../../../../shell/session";
import { ToastProvider } from "../../../../ui";
import { registerEditor } from "../../editors";
import DrivePage from "../../index";
import { DriveMock, ME_ID } from "../../mock";
import { paths } from "../../routes";
import { FakeRelay, serveRooms } from "./testing";
import { fileRooms, setFileSocket } from "./room";
import type { OfficeEditorProps } from "./types";

// React schedules its own renders here: each step waits on a latch.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

const ME = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

interface Latch {
  promise: Promise<void>;
  open(): void;
  opened(): boolean;
}
function latch(): Latch {
  const held: { open?: () => void; done: boolean } = { done: false };
  const promise = new Promise<void>((resolve) => (held.open = resolve));
  return {
    promise,
    open: () => {
      held.done = true;
      held.open?.();
    },
    opened: () => held.done,
  };
}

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

function FakeEditor({ bytes, seeder, seeded }: OfficeEditorProps) {
  if (seeder) queueMicrotask(seeded);
  return <div data-fake-editor="true">{new TextDecoder().decode(bytes)}</div>;
}

let mock: DriveMock;
let relay: FakeRelay;
let root: Root | null = null;
/** Every request, as `METHOD path`, in order. */
let asked: string[] = [];
/** Holds the readiness probe (`GET /drive/quota`) until it opens. */
let probe: Latch;
let probeBack: Latch;
let itemAsked: Latch;
let contentAsked: Latch;
let codeAsked: Latch;
let roomAsked: Latch;
/** The room's sockets, one per connection. */
let sockets = 0;
const removals: (() => void)[] = [];

beforeEach(() => {
  asked = [];
  probe = latch();
  probeBack = latch();
  itemAsked = latch();
  contentAsked = latch();
  codeAsked = latch();
  roomAsked = latch();
  sockets = 0;
  mock = new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") });
  relay = new FakeRelay();
  const rooms = serveRooms(mock, relay);
  const handle = mock.handle.bind(mock);
  mock.handle = async (method, url, headers, body) => (await rooms(method, url)) ?? handle(method, url, headers, body);
  const transport = mock.transport();
  useTransport({
    ...transport,
    request: async (method, path, headers, body) => {
      const bare = path.split("?")[0] ?? path;
      asked.push(`${method} ${bare}`);
      if (bare === "/api/v1/drive/quota") {
        await probe.promise;
        const reply = await transport.request(method, path, headers, body);
        probeBack.open();
        return reply;
      }
      if (/\/api\/v1\/drive\/items\/[^/]+$/.test(bare)) itemAsked.open();
      if (bare.endsWith("/live/base")) contentAsked.open();
      return transport.request(method, path, headers, body);
    },
  });
  setFileSocket((roomId: string, handlers: SocketHandlers) => {
    sockets += 1;
    roomAsked.open();
    return relay.socket(roomId, handlers);
  });
  const chunk = async () => {
    codeAsked.open();
    return { default: FakeEditor };
  };
  removals.push(registerEditor({ id: "link-docx", name: "Document", types: [".docx", DOCX], edits: true, component: lazy(chunk), preload: chunk }));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  sessionStorage.clear();
  localStorage.clear();
  for (const name of ["drive:open", "drive:usable"]) performance.clearMarks(name);
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  fileRooms.releaseAll();
  setFileSocket(null);
  while (removals.length) removals.pop()?.();
  relay.destroy();
});

const idOf = (name: string) => [...mock.items.values()].find((item) => item.name === name)?.id ?? "";
/** The file's own read and its content, as the transport is asked for them. */
const itemPath = (id: string) => `GET /api/v1/drive/items/${encodeURIComponent(id)}`;
const count = (request: string) => asked.filter((one) => one === request).length;
const editorShown = () => document.querySelector("[data-fake-editor]") !== null;
/** The list's link to the item called `name`. */
const rowLink = (name: string) => [...document.querySelectorAll<HTMLAnchorElement>("a.drive-namecell__link")].find((one) => one.textContent === name) ?? null;

function render(path: string) {
  window.history.replaceState(null, "", path);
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
}

describe("what a Drive page asks for with its readiness probe", () => {
  it("asks for the file, its editor's code, its content and its room while the readiness probe is out, and each once", async () => {
    const id = idOf("Proposal draft.docx");
    render(paths.item(id));
    await Promise.all([itemAsked.promise, codeAsked.promise, contentAsked.promise, roomAsked.promise]);
    // The probe has not answered: the page has not shown the file yet.
    expect(probeBack.opened()).toBe(false);
    expect(document.querySelector(".dfr")).toBeNull();
    expect(asked).toContain("GET /api/v1/drive/quota");
    const released = performance.now();
    probe.open();
    await whenDom(editorShown);
    // The file view took what the link started.
    expect(count(itemPath(id))).toBe(1);
    expect(count(`${itemPath(id)}/live/base`)).toBe(1);
    expect(sockets).toBe(1);
    // The open's clock starts with the link, not with the file view.
    const marks = performance.getEntriesByName("drive:open", "mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]?.startTime).toBeLessThan(released);
  });

  it("is not asked for ahead when the file opens from its folder's list: the file view reads it, once", async () => {
    probe.open();
    render(paths.mine());
    const id = idOf("Proposal draft.docx");
    const link = () => document.querySelector<HTMLAnchorElement>(`a.drive-namecell__link[href="${paths.item(id)}"]`);
    await whenDom(() => link() !== null);
    expect(itemAsked.opened()).toBe(false);
    link()?.click();
    await whenDom(editorShown);
    expect(count(itemPath(id))).toBe(1);
    expect(count(`${itemPath(id)}/live/base`)).toBe(1);
    expect(sockets).toBe(1);
    expect(count("GET /api/v1/drive/drives")).toBe(1);
  });

  it("leaves a folder opened from inside Drive to its own screen: its listing, the drives and the hand-overs are asked once", async () => {
    probe.open();
    render(paths.mine());
    const folder = idOf("Projects");
    await whenDom(() => rowLink("Projects") !== null);
    rowLink("Projects")?.click();
    await whenDom(() => rowLink("Timeline.pdf") !== null);
    const listings = asked.filter((one) => one === "GET /api/v1/drive/items");
    expect(listings).toHaveLength(2);
    expect(mock.calls.filter((call) => call.path === "/api/v1/drive/items" && call.query.parent_id === folder)).toHaveLength(1);
    expect(count("GET /api/v1/drive/drives")).toBe(1);
    expect(count("GET /api/v1/drive/handovers")).toBe(1);
  });
});
