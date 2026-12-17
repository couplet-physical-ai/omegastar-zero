// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, choose, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { LayoutTab } from "./LayoutTab";

const field = (name: string) => document.body.querySelector(`[name="${name}"]`) as HTMLInputElement;

const mark = (name: string) => document.body.querySelector(`label[for="${field(name).id}"] .ui-field__mark`)?.textContent;

const TASKS = {
  slug: "tasks",
  status: "live",
  revision: 1,
  spec: { title: "Tasks", fields: { name: { type: "string", required: true }, done: { type: "boolean" } } },
  created_at: "",
  updated_at: "",
};

function server(put: () => { status: number; body?: unknown }, apis: unknown[] = []) {
  return fakeApi(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/platform/layout/overlays") return { status: 200, body: { items: [] } };
    if (method === "GET" && path === "/api/v1/platform/apis") return { status: 200, body: { items: apis, next_cursor: null } };
    if (method === "GET" && path === "/api/v1/platform/apis/tasks") return { status: 200, body: TASKS };
    if (method === "PUT" && path === "/api/v1/platform/layout/overlays/org") return put();
    return undefined;
  });
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

const DESIGN = {
  slug: "design",
  name: "Design team",
  scope: "audience",
  audience: { everyone: false, people: [], roles: ["member"], groups: [] },
  priority: 10,
  enabled: true,
  locked: false,
  ops: [],
  revision: 1,
};

describe("Deleting an audience layer", () => {
  it("asks, deletes the saved layer and loads the layout again", async () => {
    let overlays = [DESIGN];
    const calls = fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/platform/layout/overlays") return { status: 200, body: { items: overlays } };
      if (method === "DELETE" && path === "/api/v1/platform/layout/overlays/design") {
        overlays = [];
        return { status: 204 };
      }
      return undefined;
    });
    const host = await render(<LayoutTab />);
    await settle();
    expect(button(host, "Delete layer")).toBeNull();
    await choose(host.querySelector('select[aria-label="Layer"]'), "design");
    await click(button(host, "Delete layer"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.textContent).toContain("Delete Design team?");
    await submit(button(dialog, "Delete layer"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/platform/layout/overlays/design"]);
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(0);
    expect(host.querySelector('select[aria-label="Layer"]')?.textContent).not.toContain("Design team");
    expect(host.textContent).toContain("All changes saved");
  });

  it("drops a layer that was never saved without asking the server", async () => {
    const calls = fakeApi(({ method, path }) => (method === "GET" && path === "/api/v1/platform/layout/overlays" ? { status: 200, body: { items: [] } } : undefined));
    const host = await render(<LayoutTab />);
    await settle();
    await click(button(host, "Audience layer"));
    await type(field("name"), "Sales");
    await submit(field("name"));
    expect(host.querySelector('select[aria-label="Layer"]')?.textContent).toContain("Sales");
    await click(button(host, "Delete layer"));
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(host.querySelector('select[aria-label="Layer"]')?.textContent).not.toContain("Sales");
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });
});

describe("Layout editor", () => {
  it("keeps the unsaved layer when the save fails, says why at the top, and gives it back after a reload", async () => {
    const calls = server(() => invalid("invalid_spec", "ops[0].node.id: must match ^[a-z0-9][a-z0-9._:/~-]{0,127}$"));
    const host = await render(<LayoutTab />);
    await settle();
    await click(button(host, "Space"));
    await type(field("text"), "Sales");
    await submit(field("text"));
    expect(host.textContent).toContain("Unsaved changes");

    await click(button(host, "Save layout"));
    await settle();
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(host.querySelector(".ui-form__message")?.textContent).toContain("Everyone: ops[0].node.id: must match");
    expect(host.textContent).toContain("Unsaved changes");
    expect(storedDrafts()).toContain("Sales");

    await unmount();
    const again = await render(<LayoutTab />);
    await settle();
    expect(again.textContent).toContain("Sales");
    expect(again.textContent).toContain("Unsaved changes");
  });

  it("checks a new space and a new page on the page before adding them", async () => {
    server(() => ({ status: 500 }));
    const host = await render(<LayoutTab />);
    await settle();
    expect(unmarkedFields(host)).toEqual([]);
    await click(button(host, "Space"));
    expect(unmarkedFields(document.body)).toEqual([]);
    await submit(field("text"));
    expect(fieldError(field("text"))).toBe("Title is required.");
    await click(button(document.body, "Cancel"));

    await click(button(host, "New page"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(mark("api")).toBe("Required");
    expect(field("api").getAttribute("aria-required")).toBe("true");
    await submit(field("title"));
    expect(fieldError(field("title"))).toBe("Title is required.");
    expect(fieldError(field("api"))).toBe("API is required.");
    expect(host.textContent).toContain("All changes saved");
  });

  it("needs an API for a new page only when its view reads one", async () => {
    server(() => ({ status: 500 }));
    const host = await render(<LayoutTab />);
    await settle();
    await click(button(host, "New page"));
    await type(field("title"), "Notes");
    await choose(field("view"), "os.text");
    expect(field("api")).toBeNull();
    await submit(field("title"));
    expect(document.body.querySelector("dialog[open]")).toBeNull();
    expect(host.textContent).toContain("Unsaved changes");
    expect(unmarkedFields(host)).toEqual([]);
  });

  it("marks every setting of a page's views and of an audience layer optional", async () => {
    server(() => ({ status: 500 }), [TASKS]);
    const host = await render(<LayoutTab />);
    await settle();
    await click(button(host, "New page"));
    await type(field("title"), "Open tasks");
    await choose(field("api"), "tasks");
    await settle();
    expect([...document.body.querySelectorAll("dialog legend")].map((legend) => legend.textContent)).toEqual(["Fields (all)Optional"]);
    expect(unmarkedFields(document.body)).toEqual([]);
    await submit(field("title"));
    await settle();
    expect(host.textContent).toContain("Rows per page");
    expect(unmarkedFields(host)).toEqual([]);

    await click(button(host, "Audience layer"));
    expect(unmarkedFields(document.body)).toEqual([]);
    await type(field("name"), "Design team");
    await submit(field("name"));
    expect(host.textContent).toContain("Applies to");
    expect(unmarkedFields(host)).toEqual([]);
  });
});
