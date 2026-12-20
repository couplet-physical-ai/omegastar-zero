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

  it("marks a role a removed module left behind, and says it can be deleted", async () => {
    fakeApi(() => undefined);
    const custom: AccessRole = { name: "writer", description: "", kind: "custom", permissions: ["docs:write"] };
    const left: AccessRole = { name: "inventory:admin", description: "", kind: "custom", permissions: [] };
    const host = await render(<RolesPanel roles={[...ROLES, custom, left]} catalog={CATALOG} canAdmin onRolesChanged={() => Promise.resolve()} onError={() => undefined} />);
    const badges = [...host.querySelectorAll(".access-role-item")].map((item) => [
      item.querySelector(".access-role-item__name")?.textContent,
      item.querySelector(".access-role-item__meta")?.firstElementChild?.textContent,
    ]);
    expect(badges).toEqual([
      ["inventory:admin", "Removed module"],
      ["Member", "Built-in"],
      ["writer", "Custom"],
    ]);
    await click([...host.querySelectorAll(".access-role-item")].find((item) => item.querySelector(".access-role-item__name")?.textContent === "inventory:admin") ?? null);
    expect(host.querySelector(".access-title-line + p")?.textContent).toContain("no longer runs");
    expect(button(host, "Delete role")).not.toBeNull();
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

  it("names v0.3.0 modules plainly and keeps their own permissions when a role is saved", async () => {
    const catalog: PermissionCatalogItem[] = [
      ...CATALOG,
      ...["read", "write", "admin"].flatMap((level) => [
        { id: `drive:${level}`, module: "drive", level },
        { id: `erp:${level}`, module: "erp", level },
        { id: `expenses:${level}`, module: "expenses", level },
        { id: `x.vendor_list:${level}`, module: "x.vendor_list", level },
      ]),
      { id: "drive:share_public", module: "drive", level: "share_public", description: "Make public links to files and folders" },
      { id: "erp:approve", module: "erp", level: "approve", description: "Act on approvals and cancel posted documents" },
    ];
    const calls = fakeApi(({ method, body }) => (method === "PUT" ? { status: 200, body: { name: "finance", kind: "custom", ...(body as object) } } : undefined));
    const custom: AccessRole = { name: "finance", description: "", kind: "custom", permissions: ["drive:share_public", "expenses:write", "expenses:read"] };
    const host = await render(<RolesPanel roles={[...ROLES, custom]} catalog={catalog} canAdmin onRolesChanged={() => Promise.resolve()} onError={() => undefined} />);
    await click([...host.querySelectorAll(".access-role-item")].find((item) => item.querySelector(".access-role-item__name")?.textContent === "finance") ?? null);

    const shown = [...host.querySelectorAll(".access-permission-list tbody tr")].map((row) => row.textContent);
    expect(shown).toEqual(["DriveMake public links to files and foldersdrive:share_public", "ExpensesRead", "ExpensesWrite"]);

    await click(button(host, "Edit permissions"));
    const rows = [...(matrix(host)?.querySelectorAll(".access-matrix tbody th") ?? [])].map((cell) => cell.textContent);
    expect(rows).toEqual(["Docs", "Drive", "ERP", "Expenses", "People", "Vendor list API"]);
    const own = (label: string) =>
      [...host.querySelectorAll(".access-own-permissions label")].find((item) => item.textContent === label)?.querySelector("input") as HTMLInputElement;
    // Each shows what it allows, then its id.
    expect(own("Drive: Make public links to files and foldersdrive:share_public").checked).toBe(true);
    expect(own("ERP: Act on approvals and cancel posted documentserp:approve").checked).toBe(false);

    await click(own("ERP: Act on approvals and cancel posted documentserp:approve"));
    await click(check(host, "Docs read"));
    await click(button(host, "Save role"));
    const sent = calls.filter((call) => call.method === "PUT").map((call) => call.body);
    expect(sent).toEqual([{ description: "", permissions: ["docs:read", "expenses:write", "drive:share_public", "erp:approve"] }]);
  });
});

describe("No role selected", () => {
  it("offers Create role once, in the list header, and the empty state points to it", async () => {
    const host = await render(panel());
    expect(host.textContent).toContain("Select a role");
    expect(host.textContent).toContain("make a custom one with Create role");
    expect([...host.querySelectorAll("button")].filter((item) => item.textContent === "Create role")).toHaveLength(1);
  });
});
