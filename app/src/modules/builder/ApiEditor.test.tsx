// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { activeTransport, useTransport } from "../../api/client";
import { emptyLayout } from "../../platform/layout";
import { setPlatformState } from "../../platform/nav";
import type { ApiDetail } from "../../platform/types";
import { button, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { ApiEditor } from "./ApiEditor";
import { ApisTab, DRAFT_KEY } from "./ApisTab";

const TASKS: ApiDetail = {
  slug: "tasks",
  status: "live",
  revision: 3,
  spec: { title: "Tasks", description: "", fields: { name: { type: "string", required: true } }, search: ["name"], title_field: "name" },
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;

function server(save: () => { status: number; body?: unknown }) {
  return fakeApi(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/platform/apis/tasks") return { status: 200, body: TASKS };
    if (method === "GET" && path === "/api/v1/platform/apis") return { status: 200, body: { items: [TASKS], next_cursor: null } };
    if (method === "POST" && path === "/api/v1/platform/apis/_validate") return { status: 200, body: { ok: true, issues: [], changes: [] } };
    if (method === "PUT" && path === "/api/v1/platform/apis/tasks") return save();
    return undefined;
  });
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Archived APIs", () => {
  const OLD: ApiDetail = { ...TASKS, slug: "old", status: "archived", revision: 2, spec: { ...TASKS.spec, title: "Old requests" } };

  function archivedServer() {
    let apis: ApiDetail[] = [TASKS, OLD];
    const calls = fakeApi(({ method, path, body }) => {
      if (method === "GET" && path === "/api/v1/platform/apis") return { status: 200, body: { items: apis, next_cursor: null } };
      if (method === "PUT" && path === "/api/v1/platform/apis/old") {
        const api = { ...OLD, status: "live" as const, revision: 3 };
        apis = [TASKS, api];
        return { status: 200, body: { api, changes: [], sent: body } };
      }
      if (method === "DELETE" && path === "/api/v1/platform/apis/old") {
        apis = [TASKS];
        return { status: 204 };
      }
      return undefined;
    });
    const sent: string[] = [];
    const inner = activeTransport();
    useTransport({ ...inner, request: (method, path, headers, body) => (sent.push(`${method} ${path}`), inner.request(method, path, headers, body)) });
    return { calls, sent };
  }

  it("lists archived APIs apart and restores one by saving its spec again", async () => {
    const { calls } = archivedServer();
    const host = await render(<ApisTab />);
    await settle();
    expect(host.querySelector('table[aria-label="APIs"]')?.textContent).not.toContain("Old requests");
    expect(host.querySelector('table[aria-label="Archived APIs"]')?.textContent).toContain("Old requests");
    await click(host.querySelector('[aria-label="Restore Old requests"]'));
    await settle();
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ spec: OLD.spec, note: "Restored", revision: 2, drop: [] }]);
    expect(host.querySelector('table[aria-label="Archived APIs"]')).toBeNull();
    expect(host.querySelector('table[aria-label="APIs"]')?.textContent).toContain("Old requests");
  });

  it("purges an archived API only once its slug is typed", async () => {
    const { sent } = archivedServer();
    const host = await render(<ApisTab />);
    await settle();
    await click(host.querySelector('[aria-label="Purge Old requests"]'));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    const purge = button(dialog, "Purge API") as HTMLButtonElement;
    expect(purge.disabled).toBe(true);
    await type(dialog.querySelector('input[name="confirm"]'), "old");
    expect(purge.disabled).toBe(false);
    await submit(purge);
    await settle();
    expect(sent.filter((call) => call.startsWith("DELETE"))).toEqual(["DELETE /api/v1/platform/apis/old?mode=purge"]);
    expect(host.textContent).not.toContain("Old requests");
  });
});

describe("API editor", () => {
  it("keeps the edited spec when the save fails and shows the server's reason on its field", async () => {
    let attempt = 0;
    const calls = server(() => {
      attempt += 1;
      if (attempt === 1) return invalid("invalid_spec", "spec: title_field: must name a field");
      return { status: 200, body: { api: { ...TASKS, revision: 4, spec: { ...TASKS.spec, title: "Chores" } }, changes: [] } };
    });
    const host = await render(<ApiEditor slug="tasks" />);
    await settle();
    await type(field(host, "title"), "Chores");
    await submit(button(host, "Save"));

    expect(fieldError(field(host, "titleField"))).toBe("Must name a field.");
    expect(field(host, "title").value).toBe("Chores");
    expect(storedDrafts()).toContain("Chores");

    await unmount();
    const again = await render(<ApiEditor slug="tasks" />);
    await settle();
    expect(field(again, "title").value).toBe("Chores");

    await submit(button(again, "Save"));
    const sent = calls.filter((call) => call.method === "PUT").map((call) => call.body as { spec: { title: string }; revision: number });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ revision: 3, spec: { title: "Chores", title_field: "name" } });
    expect(again.textContent).toContain("rev 4");
    expect(storedDrafts()).toBe("");
  });

  it("checks the title and the field list on the page before it sends anything", async () => {
    const calls = server(() => ({ status: 500 }));
    const host = await render(<ApiEditor slug="tasks" />);
    await settle();
    expect(unmarkedFields(host)).toEqual([]);
    const legends = [...host.querySelectorAll("legend")].map((legend) => legend.textContent);
    expect(legends).toEqual(["FieldsRequired", "RulesOptional"]);
    expect(host.querySelector('label[for$="-title"] .ui-field__mark')?.textContent).toBe("Required");
    await type(field(host, "title"), " ");
    await submit(button(host, "Save"));
    expect(fieldError(field(host, "title"))).toBe("Title is required.");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });
});

/** A no-code table section that shows the records of `api`. */
const table = (api: string) => [{ id: `${api}-table`, component: "os.table", props: { api } }];

describe("Archive an API", () => {
  it("asks first, names what stops and that the records stay, and archives only once confirmed", async () => {
    const pages = {
      board: { id: "board", title: "Task board", sections: [{ id: "cols", component: "os.stack", children: table("tasks") }] },
      orders: { id: "orders", title: "Orders", sections: table("orders") },
    };
    setPlatformState({ status: "ready", layout: { ...emptyLayout(), pages }, plugins: [], error: null });
    const calls = fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/platform/apis/tasks") return { status: 200, body: TASKS };
      if (method === "GET" && path === "/api/v1/platform/apis") return { status: 200, body: { items: [TASKS], next_cursor: null } };
      if (method === "DELETE" && path === "/api/v1/platform/apis/tasks") return { status: 204 };
      return undefined;
    });
    const host = await render(<ApiEditor slug="tasks" />);
    await settle();
    await click(button(host, "Archive"));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.querySelector(".ui-dialog__title")?.textContent).toContain("Tasks");
    expect(dialog.querySelector(".ui-dialog__description")?.textContent).not.toBe("");
    const stops = dialog.querySelector('[aria-label="What stops"]')?.textContent ?? "";
    expect(stops).toContain("/api/v1/x/tasks");
    expect(stops).toContain("Task board");
    expect(stops).not.toContain("Orders");

    await click(button(dialog, "Cancel"));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    await click(button(host, "Archive"));
    await submit(button(document.querySelector("dialog[open]") as HTMLElement, "Archive API"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/platform/apis/tasks"]);
    expect(document.querySelector("dialog[open]")).toBeNull();
  });
});

describe("New API", () => {
  it("fills the slug from the title, refuses a taken one on the page, and opens the editor with the draft", async () => {
    server(() => ({ status: 500 }));
    const host = await render(<ApisTab />);
    await settle();
    await click(button(host, "New API"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(field(document.body, "title").getAttribute("aria-required")).toBe("true");
    await type(field(document.body, "title"), "Tasks");
    expect(field(document.body, "slug").value).toBe("tasks");
    await submit(field(document.body, "title"));
    expect(fieldError(field(document.body, "slug"))).toBe("That slug is taken.");
    await type(field(document.body, "slug"), "chores");
    await submit(field(document.body, "slug"));
    expect(JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? "null")).toEqual({ title: "Tasks", slug: "chores" });
    expect(window.location.pathname).toContain("chores");
  });
});
