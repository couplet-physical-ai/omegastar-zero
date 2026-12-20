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

const BASE = {
  schema: "omegastar-layout/1",
  revision: "1",
  base: "stored-1",
  global: [],
  spaces: [
    {
      id: "work",
      title: "Work",
      nav: [
        { id: "tasks", label: "Tasks", page: "tasks" },
        { id: "notes", label: "Notes", page: "notes" },
      ],
    },
  ],
  pages: { tasks: { id: "tasks", title: "Tasks" }, notes: { id: "notes", title: "Notes" } },
  warnings: [],
};

const BOARD = {
  id: "acme.board",
  version: "1.0.0",
  digest: "d",
  remote: { name: "acme_board", entry: "/plugins/acme.board/remoteEntry.js" },
  exposes: { "./Board": { kind: "page" } },
  contributes: {
    spaces: [{ id: "board", name: "Planning", home: "main" }],
    pages: [{ id: "main", title: "Main board", component: "./Board" }],
    nav: [
      { space: "board", page: "main", label: "Main" },
      { space: "work", page: "main", label: "Board", index: 0 },
    ],
  },
  settings: {},
  status: "installed",
};

/** The layout tab's server with a base layout and one plugin that reaches the admin. */
function withPlugin() {
  return fakeApi(({ method, path, body }) => {
    if (method === "GET" && path === "/api/v1/platform/layout/base") return { status: 200, body: BASE };
    if (method === "GET" && path === "/api/v1/platform/layout/overlays") return { status: 200, body: { items: [] } };
    if (method === "GET" && path === "/api/v1/platform/layout") {
      return { status: 200, body: { revision: "r", base_version: "stored-1", overlays: [], plugins: [BOARD] } };
    }
    if (method === "PUT" && path === "/api/v1/platform/layout/overlays/org") {
      return { status: 200, body: { slug: "org", ...(body as object), revision: 1 } };
    }
    return undefined;
  });
}

const spaceNamed = (host: HTMLElement, title: string) =>
  [...host.querySelectorAll(".bd-space")].find(
    (space) => space.querySelector(".bd-node__title")?.textContent === title,
  ) as HTMLElement;

const entries = (space: HTMLElement) =>
  [...space.querySelectorAll(".bd-node--nav .bd-node__link")].map((link) => link.textContent);

describe("Plugins in the layout preview", () => {
  it("shows a plugin's space, entries and page, tagged and without a layer's actions", async () => {
    withPlugin();
    const host = await render(<LayoutTab />);
    await settle();
    const board = spaceNamed(host, "Planning");
    expect(board.querySelector(".bd-node--space .bd-tag")?.textContent).toBe("plugin");
    expect(board.querySelector(".bd-node--space")?.getAttribute("draggable")).toBe("false");
    expect(board.querySelector('[aria-haspopup="menu"]')).toBeNull();
    expect(board.querySelector("select")).toBeNull();
    expect(entries(board)).toEqual(["Main"]);
    // The space's tag says it for its entries.
    expect(board.querySelectorAll(".bd-node--nav .bd-tag")).toHaveLength(0);

    const work = spaceNamed(host, "Work");
    expect(entries(work)).toEqual(["Board", "Tasks", "Notes"]);
    const rows = [...work.querySelectorAll(".bd-node--nav")];
    expect(rows.map((row) => row.querySelector(".bd-tag")?.textContent ?? "")).toEqual(["plugin", "", ""]);
    expect(rows.map((row) => row.querySelector('[aria-haspopup="menu"]') !== null)).toEqual([false, true, true]);
    expect(work.querySelector('[aria-label="Work actions"]')).not.toBeNull();
    expect(work.querySelector("select")).not.toBeNull();
    expect(host.textContent).not.toContain("acme.board");

    await click(button(board, "Main"));
    expect(host.querySelector(".bd-col--wide")?.textContent).toContain("Main board");
    expect(button(host, "Open Plugins")).not.toBeNull();
    expect(button(host, "Hide page")).toBeNull();

    await click(button(host, "New page"));
    const spaces = [...field("space").querySelectorAll("option")].map((option) => option.textContent);
    expect(spaces).toEqual(["No sidebar entry", "Work"]);
  });

  it("moves a layer's own entries by their own positions, as the server places plugins after layers", async () => {
    const calls = withPlugin();
    const host = await render(<LayoutTab />);
    await settle();
    const work = spaceNamed(host, "Work");
    await click(work.querySelector('[aria-label="Notes actions"]'));
    await click(button(work, "Move up"));
    expect(entries(spaceNamed(host, "Work"))).toEqual(["Board", "Notes", "Tasks"]);
    await click(button(host, "Save layout"));
    await settle();
    const puts = calls.filter((call) => call.method === "PUT").map((call) => (call.body as { ops: unknown[] }).ops);
    expect(puts).toEqual([[{ op: "move", target: "space:work/nav:notes", index: 0 }]]);
  });

  it("still opens when the plugins cannot be loaded", async () => {
    server(() => ({ status: 500 }));
    const host = await render(<LayoutTab />);
    await settle();
    expect(host.querySelector('select[aria-label="Layer"]')).not.toBeNull();
    expect(host.textContent).toContain("No spaces yet");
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
