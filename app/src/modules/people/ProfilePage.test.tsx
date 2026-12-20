// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SessionProvider, type Me } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { button, click, render, settle, submit, unmount } from "../../ui/form/testing";
import { NavigationProvider } from "./components";
import { fakePeopleApi, PHOTOS } from "./photo-testing";
import { ProfilePage } from "./ProfilePage";

const ADMIN: Me = { id: "p0", email: "ada@example.org", name: "Ada", roles: ["admin"], permissions: ["people:read", "people:write", "people:admin"], photo_url: null };

const CALLS: string[] = [];

const person = (id: string, name: string) => ({ id, name, email: `${id}@example.org`, team_ids: [], secondary_emails: [], active: true, invite: null, timezone: "" });

function page(id: string, me: Me = ADMIN) {
  return (
    <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
      <ToastProvider>
        <NavigationProvider navigate={() => undefined}>
          <ProfilePage id={id} />
        </NavigationProvider>
      </ToastProvider>
    </SessionProvider>
  );
}

beforeEach(() => {
  PHOTOS.clear();
  CALLS.length = 0;
  fakePeopleApi(({ method, path }) => {
    if (path === "/api/modules") return { status: 200, body: { items: [] } };
    if (method === "GET" && path === "/api/v1/people/p1") return { status: 200, body: { ...person("p1", "Lin Wu"), invite: { state: "open", expires_at: "2027-01-01T00:00:00Z" } } };
    if ((method === "POST" && path === "/api/v1/people/p1/deactivate") || (method === "DELETE" && path === "/api/v1/people/p1/invite")) {
      CALLS.push(`${method} ${path}`);
      return { status: 204 };
    }
    if (method === "GET" && path === "/api/v1/people/p2") return { status: 200, body: person("p2", "Bo Chen") };
    if (method === "GET" && /^\/api\/v1\/people\/p\d\/reports$/.test(path)) return { status: 200, body: { items: [] } };
    if (method === "GET" && (path === "/api/v1/people/teams" || path === "/api/v1/people/departments")) return { status: 200, body: { items: [] } };
    if (method === "DELETE" && path === "/api/v1/people/p1/photo") {
      PHOTOS.delete("p1");
      return { status: 204 };
    }
    return undefined;
  });
});
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

/// A promise the test settles when it chooses.
function held<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  const settled: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((done) => {
    settled.resolve = done;
  });
  return { promise, resolve: (value) => settled.resolve?.(value) };
}

describe("a profile", () => {
  it("offers to remove the photo only when there is one", async () => {
    PHOTOS.add("p1");
    let host = await render(page("p1"));
    await settle();
    expect(button(host, "Remove photo")).not.toBeNull();
    await unmount();

    host = await render(page("p2"));
    await settle();
    expect(host.textContent).toContain("Bo Chen");
    expect(button(host, "Remove photo")).toBeNull();
  });

  it("stops offering it once the photo is removed", async () => {
    PHOTOS.add("p1");
    const host = await render(page("p1"));
    await settle();
    await click(button(host, "Remove photo"));
    await submit(button(document.querySelector("dialog[open]") as HTMLElement, "Remove photo"));
    await settle();
    expect(button(host, "Remove photo")).toBeNull();
  });

  it("shows the direct reports when they answer before the person", async () => {
    const bo = { ...person("p2", "Bo Chen"), manager_id: "p1" };
    fakePeopleApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      // The person answers last.
      if (method === "GET" && path === "/api/v1/people/p1") {
        return new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: person("p1", "Lin Wu") }), 30));
      }
      if (method === "GET" && path === "/api/v1/people/p1/reports") return { status: 200, body: { items: [bo] } };
      if (method === "GET" && (path === "/api/v1/people/teams" || path === "/api/v1/people/departments")) return { status: 200, body: { items: [] } };
      return undefined;
    });
    const host = await render(page("p1"));
    await settle(60);
    expect(host.textContent).toContain("Lin Wu");
    expect(host.querySelector(".people-report-list")?.textContent).toContain("Bo Chen");
    expect(host.textContent).not.toContain("No direct reports");
  });

  it("shows the loading state, not a 0 count, until the reports arrive", async () => {
    const bo = { ...person("p2", "Bo Chen"), manager_id: "p1" };
    const reports = held<{ status: number; body: unknown }>();
    fakePeopleApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (method === "GET" && path === "/api/v1/people/p1") return { status: 200, body: person("p1", "Lin Wu") };
      // The reports answer only when the test says so.
      if (method === "GET" && path === "/api/v1/people/p1/reports") return reports.promise;
      if (method === "GET" && (path === "/api/v1/people/teams" || path === "/api/v1/people/departments")) return { status: 200, body: { items: [] } };
      return undefined;
    });
    const host = await render(page("p1"));
    await settle();
    const section = () => [...host.querySelectorAll(".people-detail-section")].find((each) => each.textContent?.startsWith("Direct reports")) as HTMLElement;
    expect(host.textContent).toContain("Lin Wu");
    expect(section().querySelector(".people-count")).toBeNull();
    expect(section().textContent).not.toContain("No direct reports");
    expect(section().textContent).not.toContain("0");
    expect(section().querySelector("[role=status]")?.textContent).toContain("Loading reports");
    reports.resolve({ status: 200, body: { items: [bo] } });
    await settle();
    expect(section().querySelector(".people-count")?.textContent).toBe("1");
    expect(section().querySelector("[role=status]")).toBeNull();
    expect(section().textContent).toContain("Bo Chen");
  });

  it("says 'their initials' when removing someone else's photo", async () => {
    PHOTOS.add("p1");
    const host = await render(page("p1"));
    await settle();
    await click(button(host, "Remove photo"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("Remove Lin Wu's photo?");
    expect(dialog.textContent).toContain("Their initials show in its place.");
    expect(dialog.textContent).not.toContain("Your initials");
  });

  it("says 'your initials' when removing your own photo from your profile", async () => {
    PHOTOS.add("p1");
    const host = await render(page("p1", { ...ADMIN, id: "p1", name: "Lin Wu", email: "p1@example.org" }));
    await settle();
    await click(button(host, "Remove photo"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("Remove your photo?");
    expect(dialog.textContent).toContain("Your initials show in its place.");
    expect(dialog.textContent).not.toContain("Their initials");
  });

  it("asks in a titled dialog before deactivating, and only Deactivate calls the server", async () => {
    const host = await render(page("p1"));
    await settle();
    await click(button(host, "Deactivate person"));
    let dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("Deactivate Lin Wu?");
    expect(dialog.textContent).toContain("They will lose access to the workspace.");
    await click(button(dialog, "Cancel"));
    await settle();
    expect(CALLS).toEqual([]);
    expect(document.querySelector("dialog[open]")).toBeNull();

    await click(button(host, "Deactivate person"));
    dialog = document.querySelector("dialog[open]") as HTMLElement;
    await submit(button(dialog, "Deactivate"));
    await settle();
    expect(CALLS).toEqual(["POST /api/v1/people/p1/deactivate"]);
    expect(host.textContent).toContain("Lin Wu has been deactivated.");
  });

  it("asks in a titled dialog before withdrawing the invite link", async () => {
    const host = await render(page("p1"));
    await settle();
    await click(button(host, "Withdraw invite link"));
    let dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("Withdraw the invite link?");
    expect(dialog.textContent).toContain("stops working at once.");
    await click(button(dialog, "Cancel"));
    await settle();
    expect(CALLS).toEqual([]);

    await click(button(host, "Withdraw invite link"));
    dialog = document.querySelector("dialog[open]") as HTMLElement;
    await submit(button(dialog, "Withdraw invite link"));
    await settle();
    expect(CALLS).toEqual(["DELETE /api/v1/people/p1/invite"]);
    expect(host.textContent).toContain("The invite link no longer works.");
    expect(button(host, "Withdraw invite link")).toBeNull();
  });

  it("does not offer to deactivate yourself on your own profile", async () => {
    let host = await render(page("p1", { ...ADMIN, id: "p1", name: "Lin Wu", email: "p1@example.org" }));
    await settle();
    expect(host.textContent).toContain("Lin Wu");
    expect(button(host, "Deactivate person")).toBeNull();
    await unmount();

    host = await render(page("p1"));
    await settle();
    expect(button(host, "Deactivate person")).not.toBeNull();
  });
});
