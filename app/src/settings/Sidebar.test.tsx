// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
});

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
