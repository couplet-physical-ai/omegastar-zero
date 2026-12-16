// @vitest-environment happy-dom
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { ToastProvider } from "../ui";
import { RouterProvider } from "./router";
import { SessionProvider } from "./session";
import { Shell } from "./Shell";
import { setSidebarLayout } from "./sidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encoder = new TextEncoder();
const MODULES = ["tasks", "chat", "docs", "people", "access"].map((id) => ({ id, name: id, enabled: true }));
const ME = { id: "p-ada", email: "ada@example.org", name: "Ada Lovelace", roles: ["admin"], permissions: [], photo_url: null };

const answer = (status: number, body: unknown) => ({ status, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });

let root: Root | null = null;
/** What `GET /api/v1/ui/sidebar` answers; null answers 404, as with the module off. */
let layout: unknown = null;

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function mount(path: string): Promise<HTMLElement> {
  useTransport({
    ...webTransport,
    request: async (_method, url) => {
      if (url.startsWith("/api/modules")) return answer(200, { items: MODULES });
      if (url === "/api/me") return answer(200, { roles: ME.roles });
      if (url === "/api/v1/ui/sidebar" && layout) return answer(200, layout);
      return answer(404, { error: { code: "not_found", message: "Not here" } });
    },
    stream: () => () => undefined,
  });
  window.history.replaceState(null, "", path);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
            <Shell />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  await wait(50);
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useTransport(webTransport);
  setSidebarLayout(null);
  layout = null;
  localStorage.clear();
});

const texts = (host: HTMLElement, selector: string) => [...host.querySelectorAll(selector)].map((node) => node.textContent);

/**
 * axe on the sidebar and top bar.
 * Contrast and label-content-name-mismatch need real layout, so the browser pass checks them.
 * Here the test checks that the controls carry no aria-label, so their names keep the visible text.
 * CSS shows the sidebar or the phone's tab bar, never both. happy-dom loads no CSS, so the tab bar is left out.
 */
async function violations(): Promise<string[]> {
  const result = await axe.run({ include: [".shell"], exclude: ["#main", ".tabbar"] }, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
  return result.violations.flatMap((violation) => violation.nodes.map((node) => `${violation.id}: ${node.target.join(" ")}`));
}

const named = (host: HTMLElement, selector: string) => host.querySelector<HTMLElement>(selector);

describe("the shell's sidebar and account button", () => {
  it("names the brand, search, account and More by what they show, and passes axe", async () => {
    const host = await mount("/settings");
    const shell = named(host, ".shell");
    expect(shell).not.toBeNull();
    for (const selector of [".sidebar__brand", ".sidebar__search", ".topbar__user", ".sidebar__more .sidebar__link"]) {
      expect(named(host, selector)?.hasAttribute("aria-label"), selector).toBe(false);
    }
    expect(named(host, ".sidebar__brand")?.textContent).toMatch(/^Omegastar Zero.+, home$/);
    expect(named(host, ".sidebar__search > span")?.textContent).toBe("Search or jump to");
    expect(named(host, ".sidebar__keys")?.getAttribute("aria-hidden")).toBe("true");
    expect(named(host, ".topbar__user .ui-visually-hidden")?.textContent).toBe("Account: ");
    expect(named(host, ".topbar__user [role=img]")?.getAttribute("aria-label")).toBe("Ada Lovelace");
    expect(named(host, ".sidebar__more .sidebar__link")?.textContent).toBe("More, now on Settings");
    expect(await violations()).toEqual([]);
  });

  it("shows only More off the pages under it", async () => {
    const host = await mount("/nowhere");
    expect(named(host, ".sidebar__more .sidebar__link")?.textContent).toBe("More");
    expect(await violations()).toEqual([]);
  });

  it("opens More in place, below the pinned pages, and remembers it for this person", async () => {
    let host = await mount("/nowhere");
    const more = () => named(host, ".sidebar__more > button");
    expect(more()?.getAttribute("aria-expanded")).toBe("false");
    expect(named(host, "#sidebar-more")?.hidden).toBe(true);
    await act(async () => more()?.click());
    expect(more()?.getAttribute("aria-expanded")).toBe("true");
    expect(named(host, "#sidebar-more")?.hidden).toBe(false);
    expect(texts(host, "#sidebar-more a")).toEqual(["ERP", "People", "Access", "Settings"]);
    expect(await violations()).toEqual([]);
    act(() => root?.unmount());
    document.body.replaceChildren();
    host = await mount("/nowhere");
    expect(more()?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => more()?.click());
    expect(localStorage.getItem("omz.sidebar.more.p-ada")).toBeNull();
  });

  it("lays the nav out as the server says, and the phone tab bar follows it", async () => {
    layout = { source: "personal", pinned: ["people", "chat", "docs", "access", "tasks"], more: ["nowhere"] };
    const host = await mount("/people");
    expect(texts(host, ".sidebar__group > a")).toEqual(["People", "Chat", "Docs", "Access", "Tasks"]);
    expect(texts(host, "#sidebar-more a")).toEqual(["ERP", "Settings"]);
    expect(texts(host, ".tabbar > a")).toEqual(["People", "Chat", "Docs", "Access"]);
    const phoneMore = named(host, "#tabbar-more-button");
    expect(named(host, "#tabbar-more")?.hidden).toBe(true);
    await act(async () => phoneMore?.click());
    expect(phoneMore?.getAttribute("aria-expanded")).toBe("true");
    expect(texts(host, "#tabbar-more a")).toEqual(["Tasks", "ERP", "Settings"]);
  });
});
