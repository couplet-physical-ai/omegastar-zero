// @vitest-environment happy-dom
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { emptyLayout } from "../platform/layout";
import { setPlatformState } from "../platform/nav";
import { pagePath } from "../platform/sdk";
import { boardPlugin, platformWith, procurePlugin } from "../platform/testing";
import { ToastProvider } from "../ui";
import { RouterProvider } from "./router";
import { SessionProvider } from "./session";
import { Shell } from "./Shell";
import { groupOpen, rememberGroupOpen, setSidebarLayout } from "./sidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encoder = new TextEncoder();
const MODULES = ["tasks", "chat", "docs", "people", "access"].map((id) => ({ id, name: id, enabled: true }));
const ME = { id: "p-ada", email: "ada@example.org", name: "Ada Lovelace", roles: ["admin"], permissions: [] as string[], photo_url: null };
const LIN = { ...ME, id: "p-lin", email: "lin@example.org", name: "Lin Example" };

const answer = (status: number, body: unknown) => ({ status, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });

let root: Root | null = null;
/** What `GET /api/modules` lists. */
let serverModules = MODULES;
/** What `GET /api/v1/ui/sidebar` answers; null answers 404, as with the module off. */
let layout: unknown = null;
/** Every request the shell sent, as `METHOD path`. */
let sent: string[] = [];

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function mount(path: string, me = ME): Promise<HTMLElement> {
  useTransport({
    ...webTransport,
    request: async (method, url) => {
      sent.push(`${method} ${url}`);
      if (method === "PATCH" && url.startsWith("/api/modules/")) {
        const id = decodeURIComponent(url.slice("/api/modules/".length));
        serverModules = serverModules.map((module) => (module.id === id ? { ...module, enabled: true } : module));
        return answer(200, serverModules.find((module) => module.id === id));
      }
      if (url.startsWith("/api/modules")) return answer(200, { items: serverModules });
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
          <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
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
  setPlatformState({ status: "idle", layout: emptyLayout(), plugins: [], error: null });
  layout = null;
  serverModules = MODULES;
  sent = [];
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

/** The server's modules with People turned off. */
const peopleOff = () => MODULES.map((module) => (module.id === "people" ? { ...module, enabled: false } : module));

describe("a module turned off in module settings", () => {
  it("gives an admin the shared off page with Turn people on, which turns it on in place", async () => {
    serverModules = peopleOff();
    const host = await mount("/people");
    expect(named(host, ".ui-page-header__title")?.textContent).toBe("People");
    expect(named(host, ".ui-state h2")?.textContent).toBe("People is turned off");
    expect(texts(host, "#main button")).toEqual(["Turn People on", "Open module settings"]);
    const turnOn = [...host.querySelectorAll<HTMLButtonElement>("#main button")].find((button) => button.textContent === "Turn People on");
    await act(async () => turnOn?.click());
    await wait(50);
    expect(sent).toContain("PATCH /api/modules/people");
    expect(named(host, ".ui-state h2")).toBeNull();
  });

  it("opens a page that is on but not for this person, so the page itself says who to ask", async () => {
    const host = await mount("/access", { ...LIN, roles: ["member"] });
    for (let tries = 0; tries < 60 && !named(host, ".ui-page-header__title"); tries += 1) await wait(50);
    expect(named(host, ".ui-page-header__title")?.textContent).toBe("Access");
    expect(host.querySelector("#main")?.textContent).not.toContain("turned off");
  });

  it("gives a member who opens an admin-only page the shared no-access page", async () => {
    const host = await mount("/builder", { ...LIN, roles: ["member"] });
    expect(named(host, ".ui-page-header__title")?.textContent).toBe("Builder");
    expect(named(host, ".ui-empty__icon")).not.toBeNull();
    expect(texts(host, "#main button")).toEqual([]);
  });

  it("still says an unknown address matches no page", async () => {
    const host = await mount("/no-such-page", { ...LIN, roles: ["member"] });
    expect(named(host, ".ui-page-header__title")).toBeNull();
    expect(texts(host, "#main button")).toEqual(["Go home"]);
  });

  it("tells a member to ask an admin, with no button", async () => {
    serverModules = peopleOff();
    const host = await mount("/people", { ...LIN, roles: ["member"] });
    expect(named(host, ".ui-state h2")?.textContent).toBe("People is turned off");
    expect(host.querySelector("#main")?.textContent).toContain("Ask an admin to turn it on.");
    expect(texts(host, "#main button")).toEqual([]);
  });
});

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
    expect(named(host, ".topbar__user .ui-visually-hidden")?.textContent).toBe("Account: Ada Lovelace");
    expect(named(host, ".topbar__user [role=img]")?.getAttribute("aria-label")).toBe("Ada Lovelace");
    expect(named(host, ".sidebar__more .sidebar__link")?.textContent).toBe("More, now on Settings");
    expect(await violations()).toEqual([]);
  });

  it("names a member's account button by email when the member has no name", async () => {
    const host = await mount("/settings", { ...LIN, name: " ", roles: [] });
    expect(named(host, ".topbar__user .ui-visually-hidden")?.textContent).toBe("Account: lin@example.org");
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

  it("opens the phone's More list as a dialog titled More over a backdrop that closes it", async () => {
    const host = await mount("/tasks");
    expect(named(host, ".tabbar-more__backdrop")).toBeNull();
    await act(async () => named(host, "#tabbar-more-button")?.click());
    const sheet = named(host, "#tabbar-more");
    expect(sheet?.getAttribute("role")).toBe("dialog");
    const title = named(host, `#${sheet?.getAttribute("aria-labelledby")}`);
    expect(title?.tagName).toBe("H2");
    expect(title?.textContent).toBe("More");
    await act(async () => named(host, ".tabbar-more__backdrop")?.click());
    expect(sheet?.hidden).toBe(true);
    expect(named(host, ".tabbar-more__backdrop")).toBeNull();
  });

  it("leaves out the pages a member cannot use, and shows them once the member holds the permission", async () => {
    serverModules = ["tasks", "chat", "docs", "people", "access", "proxmox"].map((id) => ({ id, name: id, enabled: true }));
    const member = { ...ME, roles: ["member"], permissions: ["people:read"] };
    let host = await mount("/tasks", member);
    expect(texts(host, "#sidebar-more a")).toEqual(["ERP", "People", "Settings"]);
    act(() => root?.unmount());
    document.body.replaceChildren();
    host = await mount("/tasks", { ...member, permissions: ["access:read", "proxmox:read"] });
    expect(texts(host, "#sidebar-more a")).toEqual(["ERP", "People", "Access", "Proxmox", "Settings"]);
  });
});

/** The sidebar's top rows: each link's text, and each fold's button text. */
const rows = (host: HTMLElement) =>
  [...host.querySelectorAll(".sidebar__group > *")].map((row) => (row instanceof HTMLAnchorElement ? row : row.querySelector("button"))?.textContent);

const REQUESTS = pagePath("plugin:service.procure/requests");

const group = (host: HTMLElement) => named(host, '[aria-controls="sidebar-group-procure"]');

async function remount(path: string, me = ME): Promise<HTMLElement> {
  act(() => root?.unmount());
  document.body.replaceChildren();
  return mount(path, me);
}

describe("a module's sidebar group", () => {
  it("sits closed after the pinned pages, opens in place, and stays open for this person only", async () => {
    setPlatformState(platformWith([procurePlugin(), boardPlugin()]));
    let host = await mount("/nowhere");
    expect(rows(host)).toEqual(["Tasks", "Chat", "Docs", "Procurement", "More"]);
    expect(group(host)?.getAttribute("aria-expanded")).toBe("false");
    expect(named(host, "#sidebar-group-procure")?.hidden).toBe(true);
    expect(group(host)?.hasAttribute("aria-label")).toBe(false);
    await act(async () => group(host)?.click());
    expect(group(host)?.getAttribute("aria-expanded")).toBe("true");
    expect(named(host, "#sidebar-group-procure")?.hidden).toBe(false);
    expect(named(host, "#sidebar-group-procure")?.getAttribute("aria-label")).toBe("Procurement");
    expect(texts(host, "#sidebar-group-procure a")).toEqual(["Home", "Requests", "Approvals"]);
    // Another plugin's space keeps its place under More, as a titled list.
    expect(texts(host, "#sidebar-more .sidebar__more-title")).toEqual(["Board"]);
    expect(await violations()).toEqual([]);

    host = await remount("/nowhere");
    expect(group(host)?.getAttribute("aria-expanded")).toBe("true");
    expect(named(host, ".sidebar__more > button")?.getAttribute("aria-expanded")).toBe("false");
    host = await remount("/nowhere", LIN);
    expect(group(host)?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => group(host)?.click());
    await act(async () => group(host)?.click());
    expect(localStorage.getItem("omz.sidebar.group.p-lin.procure")).toBeNull();
    expect(localStorage.getItem("omz.sidebar.group.p-ada.procure")).toBe("open");
  });

  it("names the page that is open inside it while it is closed", async () => {
    setPlatformState(platformWith([procurePlugin()]));
    const host = await mount(REQUESTS);
    expect(group(host)?.textContent).toBe("Procurement, now on Requests");
    expect(group(host)?.classList.contains("is-current")).toBe(true);
    expect(named(host, ".sidebar__more > button")?.textContent).toBe("More");
    await act(async () => group(host)?.click());
    expect(group(host)?.textContent).toBe("Procurement");
    expect(group(host)?.classList.contains("is-current")).toBe(false);
    expect(named(host, `#sidebar-group-procure a[href="${REQUESTS}"]`)?.getAttribute("aria-current")).toBe("page");
    expect(await violations()).toEqual([]);
  });

  it("finds the open page when its address is typed rather than encoded, as a toast or notification gives it", async () => {
    setPlatformState(platformWith([procurePlugin()]));
    const host = await mount("/p/plugin:service.procure/requests");
    expect(group(host)?.textContent).toBe("Procurement, now on Requests");
    expect(group(host)?.classList.contains("is-current")).toBe(true);
    await act(async () => group(host)?.click());
    expect(named(host, `#sidebar-group-procure a[href="${REQUESTS}"]`)?.getAttribute("aria-current")).toBe("page");
  });

  it("goes where the layout puts it: pinned among the pages, or into More", async () => {
    setPlatformState(platformWith([procurePlugin()]));
    layout = { source: "personal", pinned: ["chat", "procure", "docs"], more: [] };
    let host = await mount("/nowhere");
    expect(rows(host)).toEqual(["Chat", "Procurement", "Docs", "More"]);

    layout = { source: "default", pinned: ["chat"], more: ["procure", "people"] };
    host = await remount(REQUESTS);
    expect(rows(host)).toEqual(["Chat", "More, now on Requests"]);
    expect(named(host, "#sidebar-more > .sidebar__fold:first-child > button")?.getAttribute("aria-controls")).toBe("sidebar-group-procure");
    await act(async () => named(host, ".sidebar__more > button")?.click());
    expect(group(host)?.textContent).toBe("Procurement, now on Requests");
    expect(texts(host, "#sidebar-more > a")).toEqual(["People", "Tasks", "Docs", "ERP", "Access"]);
    expect(await violations()).toEqual([]);
  });

  it("opens in place in the phone's More list, never takes a tab, and remembers it for this person like the sidebar", async () => {
    setPlatformState(platformWith([procurePlugin()]));
    const host = await mount(REQUESTS);
    expect(texts(host, ".tabbar > a")).toEqual(["Tasks", "Chat", "Docs"]);
    const phoneMore = named(host, "#tabbar-more-button");
    expect(phoneMore?.getAttribute("aria-current")).toBe("page");
    await act(async () => phoneMore?.click());
    const phoneGroup = () => named(host, '[aria-controls="tabbar-group-procure"]');
    expect(named(host, "#tabbar-more .tabbar-sheet > *:first-child button")).toBe(phoneGroup());
    expect(phoneGroup()?.textContent).toBe("Procurement, now on Requests");
    expect(named(host, "#tabbar-group-procure")?.hidden).toBe(true);
    await act(async () => phoneGroup()?.click());
    expect(phoneGroup()?.getAttribute("aria-expanded")).toBe("true");
    expect(named(host, "#tabbar-more")?.hidden).toBe(false);
    expect(texts(host, "#tabbar-group-procure a")).toEqual(["Home", "Requests", "Approvals"]);
    // one stored state per person and group: the sidebar's group follows, and it is saved
    expect(group(host)?.getAttribute("aria-expanded")).toBe("true");
    expect(groupOpen(ME.id, "procure")).toBe(true);
    // closing and opening the list keeps it open
    await act(async () => phoneMore?.click());
    expect(named(host, "#tabbar-more")?.hidden).toBe(true);
    await act(async () => phoneMore?.click());
    expect(phoneGroup()?.getAttribute("aria-expanded")).toBe("true");
    // closing it is saved too
    await act(async () => phoneGroup()?.click());
    expect(groupOpen(ME.id, "procure")).toBe(false);
  });

  it("opens the phone's More list with the group as this person left it on this device", async () => {
    setPlatformState(platformWith([procurePlugin()]));
    rememberGroupOpen(ME.id, "procure", true);
    const host = await mount(REQUESTS);
    await act(async () => named(host, "#tabbar-more-button")?.click());
    expect(named(host, '[aria-controls="tabbar-group-procure"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(named(host, "#tabbar-group-procure")?.hidden).toBe(false);
  });
});

/** Each row's label and icon, in order: links, and the buttons of folds, but not the pages inside a fold. */
const navRows = (found: Element[]) =>
  found.map((row) => {
    const link = row instanceof HTMLAnchorElement ? row : row.querySelector(":scope > button, :scope > a");
    const icon = link?.querySelector("svg");
    return `${link?.querySelector("span")?.textContent} ${icon?.getAttribute("width")} ${icon?.querySelector("path")?.getAttribute("d")}`;
  });

describe("the sidebar and the phone's More list", () => {
  it("show the same pages and groups in the same order with the same icons", async () => {
    serverModules = ["tasks", "chat", "docs", "drive", "meet", "erp", "expenses", "sign", "people", "connections", "access"].map((id) => ({ id, name: id, enabled: true }));
    setPlatformState(platformWith([procurePlugin()]));
    const host = await mount("/nowhere");
    await act(async () => named(host, ".sidebar__more > button")?.click());
    await act(async () => named(host, "#tabbar-more-button")?.click());
    const sidebar = navRows([...host.querySelectorAll(".sidebar__group > :not(.sidebar__more)"), ...host.querySelectorAll("#sidebar-more > a, #sidebar-more > .sidebar__fold, #sidebar-more > .sidebar__more-group > a")]);
    const phone = navRows([...host.querySelectorAll(".tabbar > a"), ...host.querySelectorAll(".tabbar-sheet > a, .tabbar-sheet > .tabbar-sheet__fold, .tabbar-sheet > .tabbar-sheet__group > a")]);
    expect(sidebar.map((row) => row.split(" ")[0])).toEqual([
      "Tasks",
      "Chat",
      "Docs",
      "Procurement",
      "Drive",
      "Meetings",
      "ERP",
      "Expenses",
      "Sign",
      "People",
      "Connections",
      "Access",
      "Settings",
    ]);
    expect(phone).toEqual(sidebar);
    // every row has its own glyph, so no page falls back to the generic one
    expect(new Set(sidebar.map((row) => row.split(" ").slice(1).join(" "))).size).toBe(sidebar.length);
  });
});

describe("moving between pages", () => {
  it("starts each page at its top, not where the last page was scrolled", async () => {
    const host = await mount("/nowhere");
    const main = host.querySelector<HTMLElement>("#main");
    if (!main) throw new Error("no #main");
    main.scrollTop = 650;
    const link = [...host.querySelectorAll<HTMLAnchorElement>("a.sidebar__link")].find((a) => a.getAttribute("href") !== window.location.pathname);
    if (!link) throw new Error("no sidebar link");
    await act(async () => link.click());
    await wait(20);
    expect(window.location.pathname).toBe(link.getAttribute("href"));
    expect(main.scrollTop).toBe(0);
  });
});
