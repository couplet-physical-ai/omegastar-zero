// @vitest-environment happy-dom

// Sign-out starts the window over. Pages, plugins, module stores and drafts live in the window's memory.
// So the next person who signs in finds none of the last one's.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App, freshWindow } from "./App";
import { useTransport } from "./api/client";
import { webTransport } from "./api/transport";
import { RouterProvider } from "./shell/router";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encoder = new TextEncoder();
const answer = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: encoder.encode(JSON.stringify(body)),
});
const ADMIN = {
  id: "p-ada",
  email: "ada@example.org",
  name: "Ada Lovelace",
  roles: ["admin"],
  permissions: [] as string[],
  photo_url: null,
};

let root: Root | null = null;
const asked: string[] = [];

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function signedInAsAdmin(): Promise<HTMLElement> {
  useTransport({
    ...webTransport,
    request: async (method, url) => {
      asked.push(`${method} ${url}`);
      if (url === "/healthz") return answer(200, { ok: true, version: "0.3.0", mode: "ready" });
      if (url === "/api/me") return answer(200, ADMIN);
      if (url.startsWith("/api/modules")) return answer(200, { items: [{ id: "people", name: "People", enabled: true }] });
      if (url === "/api/auth/logout") return answer(200, {});
      return answer(404, { error: { code: "not_found", message: "Not here" } });
    },
    stream: () => () => undefined,
  });
  window.history.replaceState(null, "", "/people/p-ada");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <App />
      </RouterProvider>,
    ),
  );
  await wait(100);
  return host;
}

function click(element: Element | null | undefined): void {
  if (!(element instanceof HTMLElement)) throw new Error("nothing to click");
  act(() => element.click());
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useTransport(webTransport);
  asked.length = 0;
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("signing out", () => {
  it("ends the session, then starts the window over on the home page", async () => {
    const start = vi.spyOn(freshWindow, "start").mockImplementation(() => undefined);
    sessionStorage.setItem("omz.draft.chat/compose", JSON.stringify({ v: { text: "for Ada only" } }));
    localStorage.setItem("omz.people.recent", JSON.stringify([{ id: "p-x", name: "X", email: "x@example.org" }]));
    localStorage.setItem("omz.plugin.acme.board.filter", JSON.stringify("mine"));
    localStorage.setItem("omz.theme", "dark");
    const host = await signedInAsAdmin();
    const before = asked.length;
    const account = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Account: Ada Lovelace"));
    click(account);
    const signOut = [...host.querySelectorAll("[role=menuitem]")].find((b) => b.textContent?.includes("Sign out"));
    click(signOut);
    await wait(50);
    expect(asked).toContain("POST /api/auth/logout");
    expect(start).toHaveBeenCalledTimes(1);
    // The window is not re-rendered for the next person: no new boot asks who is signed in before the reload.
    expect(asked.slice(before).filter((line) => line === "GET /api/me")).toEqual([]);
    // What Ada typed and picked is gone from the browser; the device's theme stays.
    expect(sessionStorage.getItem("omz.draft.chat/compose")).toBeNull();
    expect(localStorage.getItem("omz.people.recent")).toBeNull();
    expect(localStorage.getItem("omz.plugin.acme.board.filter")).toBeNull();
    expect(localStorage.getItem("omz.theme")).toBe("dark");
  });

  it("starts over at the root path, whatever page was open", () => {
    const replace = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, replace } as Location);
    freshWindow.start();
    expect(replace).toHaveBeenCalledWith("/");
  });
});
