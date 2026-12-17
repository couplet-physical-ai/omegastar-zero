// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, click, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { RolesPanel } from "./RolesPanel";
import type { AccessRole, PermissionCatalogItem } from "./state";

const CATALOG: PermissionCatalogItem[] = ["read", "write", "admin"].flatMap((level) => [
  { id: `docs:${level}`, module: "docs", level },
  { id: `people:${level}`, module: "people", level },
]);
const ROLES: AccessRole[] = [{ name: "member", description: "", kind: "builtin", permissions: ["docs:read"] }];

let refreshed = 0;
const panel = () => (
  <RolesPanel
    roles={ROLES}
    catalog={CATALOG}
    canAdmin
    onRolesChanged={() => {
      refreshed += 1;
      return Promise.resolve();
    }}
    onError={() => undefined}
  />
);

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;
const check = (host: HTMLElement, label: string) => host.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
const group = (host: ParentNode, legend: string) =>
  [...host.querySelectorAll("fieldset")].find((item) => item.querySelector(":scope > legend")?.textContent?.startsWith(legend)) ?? null;
const matrix = (host: HTMLElement) => group(host, "Permissions");

beforeEach(() => {
  sessionStorage.clear();
  refreshed = 0;
});
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Create a custom role", () => {
  it("keeps the name and permissions when the server refuses them, with the reason on the name", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path, body }) => {
      if (method === "POST" && path === "/api/v1/access/roles") {
        attempt += 1;
        if (attempt === 1) return invalid("invalid_role_name", "ops cannot be a custom role name", { name: "ops cannot be a custom role name" });
        return { status: 201, body: { ...(body as object), kind: "custom" } };
      }
      return undefined;
    });
    const host = await render(panel());
    await click(button(host, "Create role"));
    expect(unmarkedFields(host)).toEqual([]);
    expect(matrix(host)?.querySelector("legend")?.textContent).toBe("PermissionsRequired");
    await type(field(host, "name"), "ops");
    await type(field(host, "description"), "Runs the servers");
    await click(check(host, "Docs write"));
    await submit(field(host, "name"));

    expect(fieldError(field(host, "name"))).toBe("Ops cannot be a custom role name.");
    expect(field(host, "name").value).toBe("ops");
    expect(field(host, "description").value).toBe("Runs the servers");
    expect(check(host, "Docs write").checked).toBe(true);
    expect(check(host, "Docs read").checked).toBe(true);
    expect(storedDrafts()).toContain("docs:write");

    await submit(field(host, "name"));
    const sent = calls.filter((call) => call.method === "POST").map((call) => call.body);
    expect(sent).toEqual([
      { name: "ops", description: "Runs the servers", permissions: ["docs:write"] },
      { name: "ops", description: "Runs the servers", permissions: ["docs:write"] },
    ]);
    expect(refreshed).toBe(1);
    expect(storedDrafts()).toBe("");
  });

  it("checks the name and asks for a permission before it sends anything", async () => {
    const calls = fakeApi(() => undefined);
    const host = await render(panel());
    await click(button(host, "Create role"));
    await type(field(host, "name"), "Ops Team");
    await submit(field(host, "name"));
    expect(fieldError(field(host, "name"))).toBe("Use lowercase letters, digits, dots, dashes and underscores.");
    expect(fieldError(matrix(host))).toBe("Choose at least one permission.");
    expect(calls).toHaveLength(0);

    await type(field(host, "name"), "member");
    await submit(field(host, "name"));
    expect(fieldError(field(host, "name"))).toBe("member is a built-in role. Choose another name.");
    expect(calls).toHaveLength(0);
  });

  it("marks the permissions Optional when an existing role is edited", async () => {
    fakeApi(() => undefined);
    const custom: AccessRole = { name: "writer", description: "", kind: "custom", permissions: ["docs:write"] };
    const host = await render(<RolesPanel roles={[...ROLES, custom]} catalog={CATALOG} canAdmin onRolesChanged={() => Promise.resolve()} onError={() => undefined} />);
    await click([...host.querySelectorAll(".access-role-item")].find((item) => item.querySelector(".access-role-item__name")?.textContent === "writer") ?? null);
    await click(button(host, "Edit permissions"));
    expect(unmarkedFields(host)).toEqual([]);
    expect(matrix(host)?.querySelector("legend")?.textContent).toBe("PermissionsOptional");
  });
});
