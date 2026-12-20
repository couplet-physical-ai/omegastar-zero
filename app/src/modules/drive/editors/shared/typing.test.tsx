// @vitest-environment happy-dom
// Typing renders only what changed. A keystroke moves the Saved word (Saving, then Saved) and nothing else.
// An editor that hands over the same toolbar on every selection renders nothing.
import { act, lazy, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";

import { useTransport } from "../../../../api/client";
import { RouterProvider } from "../../../../shell/router";
import { SessionProvider } from "../../../../shell/session";
import { ToastProvider } from "../../../../ui";
import { registerEditor } from "../../editors";
import DrivePage from "../../index";
import { DriveMock, ME_ID } from "../../mock";
import { paths } from "../../routes";
import { fileRooms, setFileSocket } from "./room";
import { FakeRelay, serveRooms } from "./testing";
import type { OfficeEditorProps, ToolbarAction } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Renders of the frame: it reads who is here once per render. */
const counts = vi.hoisted(() => ({ frame: 0, editor: 0 }));
vi.mock("../../../../live/presence", async (original) => {
  const real = await original<typeof import("../../../../live/presence")>();
  return {
    ...real,
    usePresence: (...args: Parameters<typeof real.usePresence>) => {
      counts.frame += 1;
      return real.usePresence(...args);
    },
  };
});

const ME = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** What the test drives the editor with. */
const handle: { doc: Y.Doc | null; setToolbar: ((actions: readonly ToolbarAction[]) => void) | null } = { doc: null, setToolbar: null };

/** An editor with no state of its own: each render is one the frame caused. */
function CountingEditor({ doc, seeder, seeded, setApi, setToolbar }: OfficeEditorProps) {
  // Once after every render of this editor.
  useEffect(() => {
    counts.editor += 1;
  });
  useEffect(() => {
    handle.doc = doc;
    handle.setToolbar = setToolbar;
    if (seeder) seeded();
    setApi({ exportFile: async () => new Blob([doc.getText("t").toString()]) });
    return () => setApi(null);
  }, [doc, seeder, seeded, setApi, setToolbar]);
  return <div data-counting-editor="true" />;
}
const chunk = async () => ({ default: CountingEditor });

let mock: DriveMock;
let relay: FakeRelay;
let root: Root | null = null;
const removals: (() => void)[] = [];

beforeEach(() => {
  mock = new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") });
  relay = new FakeRelay();
  const rooms = serveRooms(mock, relay);
  const handleRequest = mock.handle.bind(mock);
  mock.handle = async (method, url, headers, body) => (await rooms(method, url)) ?? handleRequest(method, url, headers, body);
  useTransport(mock.transport());
  setFileSocket(relay.socket);
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  sessionStorage.clear();
  localStorage.clear();
  removals.push(registerEditor({ id: "counting-docx", name: "Document", types: [".docx", DOCX], edits: true, component: lazy(chunk), preload: chunk }));
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  fileRooms.releaseAll();
  setFileSocket(null);
  while (removals.length) removals.pop()?.();
  relay.destroy();
  handle.doc = null;
  handle.setToolbar = null;
});

/** Lets the in-memory room answer: its replies and stored counts go out as microtasks. */
async function settle() {
  for (let round = 0; round < 6; round += 1) await act(async () => undefined);
}

async function until<T>(find: () => T | null | undefined | false, what: string): Promise<T> {
  for (let round = 0; round < 400; round += 1) {
    const found = find();
    if (found) return found;
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));
  }
  throw new Error(`never saw ${what}\n${document.body.innerHTML.slice(0, 2000)}`);
}

async function open(name: string) {
  const id = [...mock.items.values()].find((item) => item.name === name)?.id ?? "";
  window.history.replaceState(null, "", paths.item(id));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={ME} onSignOut={async () => undefined}>
            <DrivePage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  await until(() => document.querySelector("[data-counting-editor]") && handle.doc && handle.setToolbar, "the editor");
  await settle();
}

const word = () => document.querySelector(".dfr-bar .dfr-status")?.textContent ?? "";
const tools = (bold: boolean, run: () => void): ToolbarAction[] => [
  { id: "bold", label: "Bold", icon: "pencil", group: "format", active: bold, run },
  { id: "zoom", label: "Zoom", group: "view", menu: [{ id: "100", label: "100%", active: true, run }] },
];

describe("typing in an open file", () => {
  it("renders neither the frame nor the editor for 20 edits, and the Saved word still follows them", async () => {
    await open("Proposal draft.docx");
    const doc = handle.doc as Y.Doc;
    const words = new Set<string>();
    counts.frame = 0;
    counts.editor = 0;
    for (let edit = 0; edit < 20; edit += 1) {
      act(() => doc.getText("t").insert(0, "x"));
      words.add(word());
      await settle();
    }
    expect(doc.getText("t").length).toBe(20);
    // The room turned dirty once: that one frame render, and the editor's props did not change.
    expect(counts.frame).toBe(1);
    expect(counts.editor).toBe(0);
    // The word moved by itself: Saving while an edit was out, Saved once the room stored it.
    expect([...words].some((one) => /Saving/.test(one))).toBe(true);
    await until(() => /Saved/.test(word()), "Saved");
  });

  it("renders the frame once per toolbar change, never for the same toolbar, and runs the editor's latest action", async () => {
    await open("Proposal draft.docx");
    const setToolbar = handle.setToolbar as (actions: readonly ToolbarAction[]) => void;
    const ran: string[] = [];
    act(() => setToolbar(tools(false, () => ran.push("first"))));
    // This editor never says it is usable: its first toolbar after the room synced marks it, once.
    expect(performance.getEntriesByName("drive:usable", "mark")).toHaveLength(1);
    counts.frame = 0;
    counts.editor = 0;
    // Twenty selections that change nothing the bar shows: new objects, new closures each time.
    for (let selection = 0; selection < 20; selection += 1) act(() => setToolbar(tools(false, () => ran.push(`same ${selection}`))));
    expect(counts.frame).toBe(0);
    // The button runs the action the editor gave last.
    act(() => document.querySelector<HTMLButtonElement>('.dfr-bar button[aria-label="Bold"]')?.click());
    expect(ran).toEqual(["same 19"]);
    // Five real changes: one frame render each, and none of the editor.
    for (let change = 0; change < 5; change += 1) act(() => setToolbar(tools(change % 2 === 0, () => ran.push("changed"))));
    expect(counts.frame).toBe(5);
    expect(counts.editor).toBe(0);
    expect(document.querySelector('.dfr-bar button[aria-label="Bold"]')?.getAttribute("aria-pressed")).toBe("true");
  });
});
