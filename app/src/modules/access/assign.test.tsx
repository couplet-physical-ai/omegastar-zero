// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PermissionsProvider } from "../../ui";
import { button, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { GroupsPanel } from "./GroupsPanel";
import { PeoplePanel } from "./PeoplePanel";
import type { AccessRole } from "./state";

const ROLES: AccessRole[] = [
  { name: "member", description: "", kind: "builtin", permissions: [] },
  { name: "writer", description: "", kind: "custom", permissions: ["docs:write"] },
];
const GROUPS = [{ id: "g1", name: "teams", path: "/teams", parent_id: null }];

const admin = (node: ReactNode) => <PermissionsProvider can={() => true}>{node}</PermissionsProvider>;
const changed = () => Promise.resolve();
const checkbox = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("label.ui-check")].find((item) => item.textContent === label)?.querySelector("input") as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("A person's roles", () => {
  it("keeps the checked roles when the save is refused and shows why under the list", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/v1/access/users") return { status: 200, body: { items: [{ id: "u1", name: "Lin Wu", email: "lin@example.org", enabled: true }] } };
      if (method === "GET" && path === "/api/v1/access/users/u1/roles") return { status: 200, body: { roles: ["member"], permissions: [] } };
      if (method === "PUT" && path === "/api/v1/access/users/u1/roles") return invalid("invalid_role", "writer cannot be granted", { roles: "writer cannot be granted" });
      return undefined;
    });
    const host = await render(admin(<PeoplePanel roles={ROLES} canAdmin onRolesChanged={changed} onError={() => undefined} />));
    await settle();
    await click(host.querySelector(".access-person-select"));
    await settle();
    expect(unmarkedFields(host)).toEqual([]);
    await click(checkbox(host, "writer"));
    await submit(button(host, "Save roles"));

    const list = [...host.querySelectorAll("fieldset")].find((item) => item.querySelector("legend")?.textContent === "Direct rolesOptional") ?? null;
    expect(fieldError(list)).toBe("Writer cannot be granted.");
    expect(checkbox(host, "writer").checked).toBe(true);
    expect(checkbox(host, "Member").checked).toBe(true);
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ roles: ["member", "writer"] }]);
    expect(storedDrafts()).toContain("writer");
    expect(button(host, "Add new role…")).not.toBeNull();
  });
});

describe("Add a group", () => {
  it("keeps the name when the server refuses it and checks the name before sending", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/access/groups") return { status: 200, body: { items: GROUPS } };
      if (method === "POST" && path === "/api/v1/access/groups") return { status: 409, body: { error: { code: "already_exists", message: "A group with this name exists", hint: "" } } };
      return undefined;
    });
    const host = await render(admin(<GroupsPanel roles={ROLES} canAdmin onRolesChanged={changed} onError={() => undefined} />));
    await settle();
    await click(button(host, "Add group"));
    expect(unmarkedFields(document.body)).toEqual([]);
    const name = document.querySelector('[name="name"]') as HTMLInputElement;
    await type(name, "a/b");
    await submit(name);
    expect(fieldError(name)).toBe("A group name cannot contain a slash.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await type(name, "platform");
    await submit(name);
    expect(fieldError(name)).toBe("A group with this name exists.");
    expect(name.value).toBe("platform");
    expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([{ name: "platform", parent_id: null }]);
  });
});
