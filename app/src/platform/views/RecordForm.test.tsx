// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PermissionsProvider } from "../../ui";
import { button, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { createRecord } from "../api";
import type { Collection } from "../types";
import { RecordForm } from "./RecordForm";

const ORDERS: Collection = {
  title: "Orders",
  title_field: "name",
  fields: {
    name: { type: "string", required: true, max: 10 },
    qty: { type: "integer", min: 1, max: 50 },
    meta: { type: "json" },
    tags: { type: "array", items: { type: "string" } },
    vendor: { type: "ref", to: "vendors", title: "Vendor" },
  },
};

const VENDORS: Collection = { title: "Vendors", title_field: "label", fields: { label: { type: "string", required: true } } };

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;

function listing(path: string) {
  if (path === "/api/v1/platform/apis/vendors") return { status: 200, body: { slug: "vendors", status: "live", revision: 1, spec: VENDORS, created_at: "", updated_at: "" } };
  if (path === "/api/v1/x/vendors/_query") return { status: 200, body: { items: [{ id: "0190a3c4-0000-7000-8000-000000000001", label: "Acme" }], next_cursor: null } };
  return undefined;
}

function form(can = false) {
  return (
    <PermissionsProvider can={() => can}>
      <RecordForm slug="orders" collection={ORDERS} record={null} onSubmit={(values) => createRecord("orders", values)} />
    </PermissionsProvider>
  );
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Record form", () => {
  it("keeps the typed values when the create fails and shows the server's reason on its field", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/x/orders") {
        attempt += 1;
        if (attempt === 1) return invalid("invalid_input", "qty: must be at most 5", { qty: "must be at most 5" });
        return { status: 201, body: { id: "0190a3c4-0000-7000-8000-0000000000aa", name: "Bolts", qty: 4 } };
      }
      return listing(path);
    });
    const host = await render(form());
    await settle();
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "name"), "Bolts");
    await type(field(host, "qty"), "9");
    await submit(field(host, "name"));

    expect(fieldError(field(host, "qty"))).toBe("Must be at most 5.");
    expect(field(host, "name").value).toBe("Bolts");
    expect(field(host, "qty").value).toBe("9");
    expect(storedDrafts()).toContain("Bolts");

    await type(field(host, "qty"), "4");
    await submit(button(host, "Create"));
    const sent = calls.filter((call) => call.method === "POST" && call.path === "/api/v1/x/orders").map((call) => call.body);
    expect(sent).toEqual([{ name: "Bolts", qty: 9 }, { name: "Bolts", qty: 4 }]);
    expect(field(host, "name").value).toBe("");
    expect(storedDrafts()).toBe("");
  });

  it("checks the schema's rules on the page before it sends anything", async () => {
    const calls = fakeApi(({ path }) => listing(path));
    const host = await render(form());
    await settle();
    await type(field(host, "qty"), "0");
    await type(field(host, "meta"), "{nope");
    await submit(field(host, "qty"));

    expect(fieldError(field(host, "name"))).toBe("Name is required.");
    expect(fieldError(field(host, "qty"))).toBe("Qty must be at least 1.");
    expect(fieldError(field(host, "meta"))).toBe("Enter valid JSON.");
    await type(field(host, "name"), "Much too long");
    await type(field(host, "qty"), "2.5");
    await submit(field(host, "qty"));
    expect(fieldError(field(host, "name"))).toBe("Name can be at most 10 characters.");
    expect(fieldError(field(host, "qty"))).toBe("Enter a whole number.");
    expect(calls.some((call) => call.method === "POST" && call.path === "/api/v1/x/orders")).toBe(false);
  });

  it("says which fields the schema requires, and puts an item's error from the server on its list field", async () => {
    fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/x/orders") return invalid("invalid_input", "tags[1]: must be a string", { "tags.1": "must be a string" });
      return listing(path);
    });
    const host = await render(form());
    await settle();
    const mark = (name: string) => host.querySelector(`label[for="${field(host, name).id}"] .ui-field__mark`)?.textContent;
    expect(mark("name")).toBe("Required");
    expect(field(host, "name").getAttribute("aria-required")).toBe("true");
    expect(mark("qty")).toBe("Optional");
    expect(field(host, "qty").hasAttribute("aria-required")).toBe(false);

    await type(field(host, "name"), "Bolts");
    await type(field(host, "tags"), '["a", 2]');
    await submit(field(host, "name"));
    expect(fieldError(field(host, "tags"))).toBe("Item 2: must be a string.");
    expect(host.querySelector(".ui-form__message")).toBeNull();
  });

  it("lists a reference field's records and ends the list with Add new for people who may write them", async () => {
    fakeApi(({ path }) => listing(path));
    let host = await render(form(true));
    await settle();
    expect(unmarkedFields(host)).toEqual([]);
    let options = [...(field(host, "vendor") as unknown as HTMLSelectElement).options].map((option) => option.text);
    expect(options).toEqual(["—", "Acme", "Add new vendor…"]);
    await unmount();
    host = await render(form(false));
    await settle();
    options = [...(field(host, "vendor") as unknown as HTMLSelectElement).options].map((option) => option.text);
    expect(options).toEqual(["—", "Acme"]);
  });
});
