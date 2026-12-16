// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmount } from "../../ui/form/testing";
import { LayoutTab } from "./LayoutTab";

const field = (name: string) => document.body.querySelector(`[name="${name}"]`) as HTMLInputElement;

function server(put: () => { status: number; body?: unknown }) {
  return fakeApi(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/platform/layout/overlays") return { status: 200, body: { items: [] } };
    if (method === "GET" && path === "/api/v1/platform/apis") return { status: 200, body: { items: [], next_cursor: null } };
    if (method === "PUT" && path === "/api/v1/platform/layout/overlays/org") return put();
    return undefined;
  });
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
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
    await click(button(host, "Space"));
    await submit(field("text"));
    expect(fieldError(field("text"))).toBe("Title is required.");
    await click(button(document.body, "Cancel"));

    await click(button(host, "New page"));
    await submit(field("title"));
    expect(fieldError(field("title"))).toBe("Title is required.");
    expect(fieldError(field("api"))).toBe("API is required.");
    expect(host.textContent).toContain("All changes saved");
  });
});
