// @vitest-environment happy-dom

// A page the window's layout does not have yet: the layout is loaded once more before "Page not found".
// A window that comes back into view picks up new plugins without a reload.
// Opening a page again picks up a plugin's new version without a reload.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { ToastProvider } from "../ui";
import { emptyLayout } from "./layout";
import { loadPlatform, setPlatformState, usePlatform } from "./nav";
import { PlatformRoutes } from "./PlatformRoutes";
import { boardPlugin, platformWith } from "./testing";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encoder = new TextEncoder();
const answer = (status: number, body: unknown) => ({ status, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });

let root: Root | null = null;
let layoutReads = 0;
/** The plugins `GET /api/v1/platform/layout` lists; null answers 503. */
let served: ReturnType<typeof boardPlugin>[] | null = [];

function serve() {
  useTransport({
    ...webTransport,
    request: async (_method, url) => {
      if (url === "/api/me") return answer(200, { roles: ["member"] });
      if (url === "/api/v1/platform/layout") {
        layoutReads += 1;
        if (served === null) return answer(503, { error: { code: "not_ready", message: "Not ready" } });
        return answer(200, { revision: "r", base_version: "1", overlays: [], plugins: served });
      }
      if (url === "/api/v1/platform/layout/base") return answer(200, emptyLayout("1"));
      return answer(404, { error: { code: "not_found", message: "Not here" } });
    },
    stream: () => () => undefined,
  });
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<ToastProvider>{node}</ToastProvider>));
  await wait(50);
  return host;
}

const show = () => act(() => document.dispatchEvent(new Event("visibilitychange")));

function Spaces() {
  const { plugins } = usePlatform();
  return <p data-testid="plugins">{plugins.map((p) => p.id).join(",")}</p>;
}

function Versions() {
  const { plugins } = usePlatform();
  return <p data-testid="versions">{plugins.map((p) => `${p.id}@${p.digest}`).join(",")}</p>;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useTransport(webTransport);
  setPlatformState({ status: "idle", layout: emptyLayout(), plugins: [], error: null });
  layoutReads = 0;
  served = [];
  vi.restoreAllMocks();
});

describe("a page the window has not seen", () => {
  it("loads the layout once more and shows a plugin page turned on since", async () => {
    serve();
    setPlatformState(platformWith([]));
    served = [boardPlugin()];
    const host = await mount(<PlatformRoutes path="/p/plugin:acme.board/main" />);
    expect(layoutReads).toBe(1);
    expect(host.textContent).not.toContain("Page not found");
  });

  it("says the page is not there after one more look, and does not look again", async () => {
    serve();
    setPlatformState(platformWith([]));
    let host = await mount(<PlatformRoutes path="/p/nothing-here" />);
    expect(layoutReads).toBe(1);
    expect(host.textContent).toContain("Page not found");
    // No raw page id: people read what to do.
    expect(host.textContent).not.toContain("nothing-here");
    act(() => root?.unmount());
    document.body.replaceChildren();
    host = await mount(<PlatformRoutes path="/p/nothing-here" />);
    expect(layoutReads).toBe(1);
    expect(host.textContent).toContain("Page not found");
  });

  it("keeps the layout it has when loading it again fails", async () => {
    serve();
    setPlatformState(platformWith([boardPlugin()]));
    served = null;
    const host = await mount(
      <>
        <Spaces />
        <PlatformRoutes path="/p/gone" />
      </>,
    );
    expect(layoutReads).toBe(1);
    expect(host.querySelector('[data-testid="plugins"]')?.textContent).toBe("acme.board");
  });
});

describe("a window that comes back into view", () => {
  it("loads the layout again, at most once a minute", async () => {
    serve();
    const host = await mount(<Spaces />);
    expect(layoutReads).toBe(1);
    expect(host.querySelector('[data-testid="plugins"]')?.textContent).toBe("");
    served = [boardPlugin()];
    show();
    await wait(20);
    expect(layoutReads).toBe(1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    show();
    await wait(50);
    expect(layoutReads).toBe(2);
    expect(host.querySelector('[data-testid="plugins"]')?.textContent).toBe("acme.board");
  });
});

describe("loading the platform", () => {
  it("asks for the inputs, the person and the base at once", async () => {
    const asked: string[] = [];
    let answered = false;
    let baseWaited = true;
    useTransport({
      ...webTransport,
      request: async (_method, url) => {
        asked.push(url);
        if (url === "/api/me") return answer(200, { roles: ["member"] });
        if (url === "/api/v1/platform/layout") {
          await new Promise((resolve) => setTimeout(resolve, 30));
          answered = true;
          return answer(200, { revision: "r", base_version: "1", overlays: [], plugins: [boardPlugin()] });
        }
        if (url === "/api/v1/platform/layout/base") {
          baseWaited = answered;
          return answer(200, emptyLayout("1"));
        }
        return answer(404, { error: { code: "not_found", message: "Not here" } });
      },
      stream: () => () => undefined,
    });
    const loaded = await loadPlatform();
    expect(asked.toSorted()).toEqual(["/api/me", "/api/v1/platform/layout", "/api/v1/platform/layout/base"]);
    expect(baseWaited).toBe(false);
    expect(loaded.status).toBe("ready");
    expect(loaded.layout.pages["plugin:acme.board/main"]).toBeDefined();
  });
});

describe("a page opened again", () => {
  it("loads the layout again when the window's copy is older than 10 seconds, so a plugin update shows", async () => {
    serve();
    const old = boardPlugin();
    setPlatformState(platformWith([old]));
    served = [{ ...old, version: "0.1.4", digest: "new-digest" }];
    // Long after any earlier load of the layout in this file.
    const now = Date.now() + 100_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    let host = await mount(
      <>
        <Spaces />
        <PlatformRoutes path="/p/plugin:acme.board/main" />
      </>,
    );
    expect(layoutReads).toBe(1);
    act(() => root?.unmount());
    document.body.replaceChildren();
    // Opened again at once: the copy is new enough.
    host = await mount(<PlatformRoutes path="/p/plugin:acme.board/main" />);
    expect(layoutReads).toBe(1);
    act(() => root?.unmount());
    document.body.replaceChildren();
    served = [{ ...old, version: "0.1.5", digest: "newer-digest" }];
    vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
    host = await mount(
      <>
        <Versions />
        <PlatformRoutes path="/p/plugin:acme.board/main" />
      </>,
    );
    expect(layoutReads).toBe(2);
    expect(host.querySelector('[data-testid="versions"]')?.textContent).toBe("acme.board@newer-digest");
  });
});
