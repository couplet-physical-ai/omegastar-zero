// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { RouterProvider } from "../shell/router";
import { type Me, SessionProvider } from "../shell/session";
import { render, settle, unmount } from "../ui/form/testing";
import Settings from "./Settings";

const MEMBER: Me = { id: "p-sam", email: "sam@example.org", name: "Sam Example", roles: ["member"], permissions: [], photo_url: null };
const ADMIN: Me = { ...MEMBER, id: "p-ada", roles: ["admin"] };

/** Every request answers an empty list, or 404 for anything else. */
function server() {
  useTransport({
    ...webTransport,
    request: (_method, path) => {
      const list = path.startsWith("/api/modules") || path.startsWith("/api/v1/keys") || path.startsWith("/api/v1/audit");
      const body = list ? { items: [] } : { error: { code: "not_found", message: "not faked", hint: "" } };
      return Promise.resolve({ status: list ? 200 : 404, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(body)) });
    },
  });
}

async function open(path: string, me: Me) {
  server();
  window.history.replaceState(null, "", path);
  await render(
    <RouterProvider>
      <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
        <Settings />
      </SessionProvider>
    </RouterProvider>,
  );
  await settle(20);
}

const panel = () => document.querySelector('[role="tabpanel"]');
const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

afterEach(async () => {
  await unmount();
  useTransport(webTransport);
  window.history.replaceState(null, "", "/");
});

describe("a Settings address the person may not open", () => {
  for (const [id] of [
    ["modules", "Modules"],
    ["server", "Server"],
    ["sidebar-default", "Default sidebar"],
    ["proxmox", "Proxmox"],
  ]) {
    it(`gives a member the no-access page for /settings/${id}, keeps the tabs and the address`, async () => {
      await open(`/settings/${id}`, MEMBER);
      // The page keeps its one header, Settings: the tab shows only the notice.
      expect(panel()?.querySelector(".ui-page-header")).toBeNull();
      expect(document.querySelectorAll(".ui-page-header__title")).toHaveLength(1);
      expect(panel()?.querySelector(".ui-empty__icon")).not.toBeNull();
      expect(tabs().length).toBeGreaterThan(0);
      expect(tabs().some((tab) => tab.getAttribute("aria-selected") === "true")).toBe(false);
      // Tab still reaches the tab list with nothing selected.
      expect(tabs().filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
      expect(window.location.pathname).toBe(`/settings/${id}`);
    });
  }

  it("gives a member without audit:read the no-access page for the audit log", async () => {
    await open("/settings/audit", MEMBER);
    expect(panel()?.querySelector(".ui-page-header")).toBeNull();
    expect(panel()?.textContent).toContain("You have no access to the audit log yet");
    expect(panel()?.querySelector(".ui-empty__icon")).not.toBeNull();
  });

  it("opens the audit log for a member who holds audit:read", async () => {
    await open("/settings/audit", { ...MEMBER, permissions: ["audit:read"] });
    expect(panel()?.querySelector(".ui-page-header")).toBeNull();
    expect(tabs().find((tab) => tab.getAttribute("aria-selected") === "true")?.dataset["tab"]).toBe("audit");
  });

  it("opens an admin tab for an admin", async () => {
    await open("/settings/server", ADMIN);
    expect(panel()?.querySelector(".ui-page-header")).toBeNull();
    expect(tabs().find((tab) => tab.getAttribute("aria-selected") === "true")?.dataset["tab"]).toBe("server");
  });

  it("keeps sending an unknown tab to My API keys", async () => {
    await open("/settings/nope", MEMBER);
    expect(tabs().find((tab) => tab.getAttribute("aria-selected") === "true")?.dataset["tab"]).toBe("keys");
  });
});
