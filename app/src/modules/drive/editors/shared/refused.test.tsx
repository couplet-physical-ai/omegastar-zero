// @vitest-environment happy-dom
// A file whose room the server answers for but does not let in.
// Its socket closes before it opens while the file's read succeeds, which is how a browser sees a refused upgrade
// (403 drive_bad_origin from a page at another address).
// Named another address, the editor says where to open the server and stops trying.
// Otherwise it says so after a few tries and keeps trying until a socket gets in.
// A room that shuts before it synced says why in the page.
// Every wait is on the room's refusals, the DOM or the transport, never on a timer.
import { lazy } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../../../api/client";
import { webTransport } from "../../../../api/transport";
import type { SocketHandlers } from "../../../../live/socket";
import { RouterProvider } from "../../../../shell/router";
import { SessionProvider } from "../../../../shell/session";
import { ToastProvider } from "../../../../ui";
import { registerEditor } from "../../editors";
import DrivePage from "../../index";
import { DriveMock, ME_ID } from "../../mock";
import { paths } from "../../routes";
import type { OfficeEditorProps } from "./types";
import { onRefusal, otherAddress, REFUSALS_SAID, refusalOf, setAddressReader } from "./refusal";
import { fileRooms, setFileSocket } from "./room";
import { FakeRelay, serveRooms } from "./testing";

// React schedules its own renders here: each step waits on a latch.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

const ME = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PUBLIC = "https://drive.example.org";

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
/** Sockets the room made. */
let sockets = 0;
/** While true, every socket closes before it opens. */
let refuse = true;
/** The code a refused socket closes with: 1006 as a browser reports a refused upgrade, or a room's own refusal. */
let closeWith = 1006;
/** What the server's answers name as its public URL (`x-omz-public-url`), as the page reads it. */
let named: string | null = null;
const removals: (() => void)[] = [];

beforeEach(() => {
  sockets = 0;
  refuse = true;
  closeWith = 1006;
  named = null;
  mock = new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") });
  relay = new FakeRelay();
  const rooms = serveRooms(mock, relay);
  const handle = mock.handle.bind(mock);
  mock.handle = async (method, url, headers, body) => (await rooms(method, url)) ?? handle(method, url, headers, body);
  useTransport(mock.transport());
  setFileSocket((roomId: string, handlers: SocketHandlers) => {
    sockets += 1;
    if (!refuse) return relay.socket(roomId, handlers);
    // A refused upgrade, as a browser reports it: closed (1006) before it opened.
    queueMicrotask(() => handlers.closed(closeWith, ""));
    return { send: () => undefined, close: () => undefined };
  });
  setAddressReader(async () => named);
  removals.push(registerEditor({ id: "refused-docx", name: "Document", types: [".docx", DOCX], edits: true, component: lazy(async () => ({ default: FakeEditor })) }));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  fileRooms.releaseAll();
  setFileSocket(null);
  while (removals.length) removals.pop()?.();
  relay.destroy();
  setAddressReader(null);
  vi.unstubAllGlobals();
});

const idOf = (name: string) => [...mock.items.values()].find((item) => item.name === name)?.id ?? "";
/** Why the page says the file is not opening, null while it is opening. */
const stalled = () => document.querySelector<HTMLElement>("[data-stalled]");
const why = () => stalled()?.getAttribute("data-stalled") ?? null;
/** The bar says the room is refused, not offline. */
const barRefused = () => document.querySelector('.dfr-bar [data-word="refused"]') !== null;

/** Resolves once every socket made so far was refused and its refusal is in: nothing is in flight. */
function whenSettled(id: string, times = 1): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      const seen = refusalOf(id)?.times ?? 0;
      if (seen < times || seen !== sockets) return false;
      stop();
      resolve();
      return true;
    };
    const stop = onRefusal(() => void check());
    check();
  });
}

function open(id: string) {
  window.history.replaceState(null, "", paths.item(id));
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

describe("a file whose room the server refuses", () => {
  it("says where to open the server when this page is at another address, and stops trying", async () => {
    named = PUBLIC;
    const id = idOf("Proposal draft.docx");
    open(id);
    await whenDom(() => why() === "address" && barRefused());
    await whenSettled(id);
    // It links the same file at the server's address.
    expect(stalled()?.querySelector("a")?.getAttribute("href")).toBe(`${PUBLIC}${paths.item(id)}`);
    expect(document.querySelector("[data-first-view]")?.getAttribute("aria-busy")).toBe("false");
    // A room that is not trying makes no socket when the network comes back.
    const made = sockets;
    fileRooms.nudge();
    expect(sockets).toBe(made);
    expect(document.querySelector("[data-fake-editor]")).toBeNull();
  });

  it("says the connection is refused after a few tries where the server names no other address, then opens once a socket gets in", async () => {
    named = null;
    const id = idOf("Proposal draft.docx");
    open(id);
    // Each try ends in a refusal; the next one starts at once instead of after the room's wait.
    for (let times = 1; times < REFUSALS_SAID; times += 1) {
      await whenSettled(id, times);
      expect(stalled()).toBeNull();
      fileRooms.nudge();
    }
    await whenSettled(id, REFUSALS_SAID);
    await whenDom(() => why() === "refused" && barRefused());
    expect(stalled()?.querySelector("a")).toBeNull();
    expect(document.querySelector("[data-first-view]")?.getAttribute("aria-busy")).toBe("true");

    // The server lets the next socket in: the file opens and the words go.
    refuse = false;
    fileRooms.nudge();
    await whenDom(() => document.querySelector("[data-fake-editor]") !== null && stalled() === null);
    expect(barRefused()).toBe(false);
    expect(refusalOf(id)).toBeNull();
  });

  it("says why in the page when the room shuts before it synced", async () => {
    // The room says the person has no access to the file any more (4403).
    closeWith = 4403;
    open(idOf("Proposal draft.docx"));
    await whenDom(() => why() === "shut");
    expect(document.querySelector("[data-first-view]")?.getAttribute("aria-busy")).toBe("false");
    expect(barRefused()).toBe(false);
    expect(sockets).toBe(1);
  });

  it("reads the server's address from its answers on the web, and only there", async () => {
    setAddressReader(null);
    const answers = vi.fn(async (_url: string) => new Response("{}", { headers: { "x-omz-public-url": `${PUBLIC}/` } }));
    vi.stubGlobal("fetch", answers);
    // Through another transport (the apps, these tests) the page's address is never asked about.
    expect(await otherAddress()).toBeNull();
    expect(answers).not.toHaveBeenCalled();

    useTransport(webTransport);
    expect(await otherAddress()).toBe(PUBLIC);
    expect(answers.mock.calls[0]?.[0]).toBe("/healthz");
    // The page is at the server's address: nothing to say.
    answers.mockImplementation(async () => new Response("{}", { headers: { "x-omz-public-url": window.location.origin } }));
    expect(await otherAddress()).toBeNull();
    // An answer without the header, or none at all.
    answers.mockImplementation(async () => new Response("{}"));
    expect(await otherAddress()).toBeNull();
    answers.mockImplementation(async () => {
      throw new TypeError("network");
    });
    expect(await otherAddress()).toBeNull();
  });
});
