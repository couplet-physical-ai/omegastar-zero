// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { emptyLayout } from "../platform/layout";
import { setPlatformState } from "../platform/nav";
import { platformWith, procurePlugin } from "../platform/testing";
import { type Me, SessionProvider } from "../shell/session";
import { button, click, fakeApi, render, settle, storedDrafts, submit, unmount } from "../ui/form/testing";
import { SidebarSettings } from "./Sidebar";

const ME: Me = { id: "me", email: "lin@example.org", name: "Lin", roles: ["member"], permissions: [], photo_url: null };
const MODULES = ["tasks", "chat", "docs"].map((id) => ({ id, name: id, enabled: true }));

const page = () => (
  <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
    <SidebarSettings scope="personal" />
  </SessionProvider>
);

const pinned = () => [...document.querySelectorAll('[aria-label="Pinned"] [data-sidebar-row]')].map((row) => row.getAttribute("data-sidebar-row"));

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
  setPlatformState({ status: "idle", layout: emptyLayout(), plugins: [], error: null });
});

const more = () => [...document.querySelectorAll('[aria-label="Under More"] [data-sidebar-row]')].map((row) => row.getAttribute("data-sidebar-row"));

describe("Sidebar settings", () => {
  it("keeps the arrangement when the save fails, says why, and brings it back after a reload", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: MODULES } };
      if (method === "GET" && path === "/api/v1/ui/sidebar") return { status: 200, body: { source: "default", pinned: ["tasks", "chat", "docs"], more: [] } };
      if (method === "PUT" && path === "/api/v1/ui/sidebar/personal") return { status: 503, body: { error: { code: "db_busy", message: "the database is busy", hint: "" } } };
      return undefined;
    });
    await render(page());
    await settle();
    expect(pinned()).toEqual(["tasks", "chat", "docs"]);
    await click(button(document.body, "Move to More Chat"));
    await submit(button(document.body, "Save"));

    const sent = calls.filter((call) => call.method === "PUT").map((call) => call.body as { pinned: string[]; more: string[] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.pinned).toEqual(["tasks", "docs"]);
    expect(sent[0]?.more[0]).toBe("chat");
    expect(document.body.textContent).toContain("The database is busy.");
    expect(pinned()).toEqual(["tasks", "docs"]);
    expect(storedDrafts()).toContain("chat");

    await unmount();
    document.body.innerHTML = "";
    await render(page());
    await settle();
    expect(pinned()).toEqual(["tasks", "docs"]);
    expect(document.body.textContent).toContain("Your unsaved entries are back.");
  });
});

/** The server, with `saved` as the caller's layout. */
const server = (saved: { pinned: string[]; more: string[] } | null) => ({ method, path }: { method: string; path: string }) => {
  if (path === "/api/modules") return { status: 200, body: { items: MODULES } };
  if (method === "GET" && path === "/api/v1/ui/sidebar") return { status: 200, body: { source: "default", pinned: ["tasks", "chat", "docs"], more: [], ...saved } };
  if (method === "PUT" && path === "/api/v1/ui/sidebar/personal") return { status: 200, body: { saved: true, updated_at: "2026-12-20T00:00:00Z", ...saved } };
  return undefined;
};

describe("Sidebar settings with a group", () => {
  it("lists the group like a module, at the end of Pinned until someone moves it, and saves where it goes", async () => {
    setPlatformState(platformWith([procurePlugin()]));
    const calls = fakeApi(server(null));
    await render(page());
    await settle();
    expect(pinned()).toEqual(["tasks", "chat", "docs", "procure"]);
    const row = document.querySelector('[data-sidebar-row="procure"]');
    expect(row?.querySelector(".ui-list-item__title")?.textContent).toBe("Procurement");
    expect(row?.querySelector(".ui-list-item__meta")?.textContent).toBe("Group");
    // The phone's tab bar has no tab for a group; the preview shows it with the sidebar's pinned pages.
    expect([...document.querySelectorAll('[aria-label="Phone tab bar"] li')].map((li) => li.textContent)).toEqual(["Tasks", "Chat", "Docs", "More"]);
    expect([...document.querySelectorAll('[aria-label="Sidebar, pinned"] li')].map((li) => li.textContent)).toEqual(["Tasks", "Chat", "Docs", "Procurement"]);

    await click(button(document.body, "Move to More Procurement"));
    expect(pinned()).toEqual(["tasks", "chat", "docs"]);
    expect(more()).toEqual(["procure", "erp"]);
    await submit(button(document.body, "Save"));
    const sent = calls.filter((call) => call.method === "PUT").map((call) => call.body);
    expect(sent).toEqual([{ pinned: ["tasks", "chat", "docs"], more: ["procure", "erp"] }]);
  });

  it("starts from a layout that names the group", async () => {
    setPlatformState(platformWith([procurePlugin()]));
    fakeApi(server({ pinned: ["procure", "chat"], more: ["docs"] }));
    await render(page());
    await settle();
    expect(pinned()).toEqual(["procure", "chat"]);
    expect(more()).toEqual(["docs", "tasks", "erp"]);
  });
});
