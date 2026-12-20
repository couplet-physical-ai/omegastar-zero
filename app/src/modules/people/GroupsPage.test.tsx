// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionProvider, type Me } from "../../shell/session";
import { button, click, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { GroupsPage, emptyGroupsText } from "./GroupsPage";

const ME: Me = { id: "me", email: "admin@example.org", name: "Admin", roles: ["member"], permissions: ["people:read", "people:write"], photo_url: null };

function page() {
  return (
    <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
      <GroupsPage kind="teams" />
    </SessionProvider>
  );
}

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  vi.unstubAllGlobals();
  await unmount();
  document.body.innerHTML = "";
});

describe("Teams", () => {
  it("keeps a new team's fields when the save fails and shows the server's reason on the name", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (method === "GET" && (path === "/api/v1/people/teams" || path === "/api/v1/people/org-chart")) return { status: 200, body: { items: [] } };
      if (method === "POST" && path === "/api/v1/people/teams") {
        attempt += 1;
        if (attempt === 1) return { status: 409, body: { error: { code: "already_exists", message: "A group with this name exists", hint: "" } } };
        return { status: 201, body: { id: "t1", name: "Platform", description: "Builds the base" } };
      }
      return undefined;
    });
    const host = await render(page());
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "name"), "Platform");
    await type(field(host, "description"), "Builds the base");
    await submit(field(host, "name"));

    expect(fieldError(field(host, "name"))).toBe("A group with this name exists.");
    expect(field(host, "name").value).toBe("Platform");
    expect(field(host, "description").value).toBe("Builds the base");
    expect(storedDrafts()).toContain("Builds the base");

    await submit(button(host, "Create"));
    expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
      { name: "Platform", description: "Builds the base", lead_id: null },
      { name: "Platform", description: "Builds the base", lead_id: null },
    ]);
    expect(host.querySelector(".people-group-list")?.textContent).toContain("Platform");
    expect(storedDrafts()).toBe("");
  });

  it("shows an unknown lead on the lead", async () => {
    fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (method === "GET" && path.startsWith("/api/v1/people/")) return { status: 200, body: { items: [] } };
      if (method === "POST" && path === "/api/v1/people/teams") return invalid("unknown_lead", "no such person", { lead_id: "no such person" });
      return undefined;
    });
    const host = await render(page());
    await type(field(host, "name"), "Platform");
    await submit(field(host, "name"));
    expect(host.querySelector(".ui-field__error")?.textContent).toBe("No such person.");
    expect(host.querySelector(".ui-form__message")).toBeNull();
  });

  it("checks the name on the page before it sends anything", async () => {
    const calls = fakeApi(({ path }) => (path === "/api/modules" || path.startsWith("/api/v1/people/") ? { status: 200, body: { items: [] } } : undefined));
    const host = await render(page());
    await type(field(host, "name"), "a/b");
    await submit(field(host, "name"));
    expect(fieldError(field(host, "name"))).toBe("A name cannot contain a slash.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("marks an open team's fields and its Add a person box, then asks in the app's own dialog before deleting it", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (method === "GET" && path === "/api/v1/people/teams") return { status: 200, body: { items: [{ id: "t1", name: "Platform", description: null, lead_id: null }] } };
      if (method === "GET" && path.startsWith("/api/v1/people/")) return { status: 200, body: { items: [] } };
      if (method === "DELETE" && path === "/api/v1/people/teams/t1") return { status: 204 };
      return undefined;
    });
    const admin = { ...ME, permissions: ["people:read", "people:write", "people:admin"] };
    const host = await render(
      <SessionProvider me={admin} onSignOut={() => Promise.resolve()}>
        <GroupsPage kind="teams" />
      </SessionProvider>,
    );
    expect(unmarkedFields(host)).toEqual([]);
    const add = host.querySelector(".people-add-member .ui-field__label");
    expect([add?.firstChild?.textContent, add?.querySelector(".ui-field__mark")?.textContent]).toEqual(["Add a person", "Optional"]);
    await click(button(host, "Delete team"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("Delete team “Platform”?");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    await submit(button(dialog, "Delete team"));
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/people/teams/t1"]);
    expect(host.querySelector(".people-group-list")?.textContent ?? "").not.toContain("Platform");
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("an empty list", () => {
  it("says what the group is for and what to do next", () => {
    expect(emptyGroupsText("teams", true)).toBe("No teams yet. A team groups people who work together, so you can share with all of them at once. Fill in the form to add the first one.");
    expect(emptyGroupsText("departments", false)).toBe("No departments yet. Departments place people in the org chart and the directory filters. Ask an admin to add one.");
  });
});
