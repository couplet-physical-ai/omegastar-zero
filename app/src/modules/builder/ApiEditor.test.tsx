// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
