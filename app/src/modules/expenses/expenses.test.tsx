// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { type Transport, webTransport } from "../../api/transport";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { unmarkedFields } from "../../ui/form/testing";
import ExpensesPage from "./index";
import { monthOptions } from "./list";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const answer = (status: number, data: unknown) => ({ status, contentType: "application/json", body: encode(data) });

const ADMIN = { id: "p-1", email: "ada@example.com", name: "Ada Example", roles: ["admin"], permissions: [] as string[], photo_url: null };
const MEMBER = { id: "p-2", email: "bo@example.com", name: "Bo Example", roles: [] as string[], permissions: ["expenses:read", "expenses:write"], photo_url: null };
const READER = { id: "p-3", email: "cy@example.com", name: "Cy Example", roles: [] as string[], permissions: ["expenses:read"], photo_url: null };
const POLICY = { currency: "USD", receipt_required_above: null, categories: [{ id: "c1", name: "Travel", reimbursable: true, limit: null }] };
const ITEM = {
  id: "e1",
  person_id: "p-1",
  spent_on: "2026-12-01",
  merchant: "Example Cafe",
  amount: "12.50",
  currency: "USD",
  category: "Travel",
  purpose: "",
  payment_method: "personal_card",
  notes: "",
  reimbursable: null,
  status: "to_reimburse",
  payout_reference: null,
  read_fields: [],
  labels: { reimbursable: true, over_limit: true, needs_receipt: false },
  receipts: [],
};

interface Call {
  method: string;
  path: string;
  search: string;
  body?: unknown;
}
let calls: Call[] = [];
let receipts: unknown[] = [];
let listed: Record<string, unknown>[] = [ITEM];
let patchAnswer: { status: number; body: unknown } | null = null;
let root: Root | null = null;
/** While set, the policy request does not answer. */
let policyGate: Promise<void> | null = null;

function install(): void {
  calls = [];
  const transport: Transport = {
    ...webTransport,
    request: async (method, path, _headers, body) => {
      const url = new URL(path, "http://app.test");
      const parsed = body ? JSON.parse(new TextDecoder().decode(body)) : undefined;
      calls.push({ method, path: url.pathname, search: url.search, body: parsed });
      if (url.pathname === "/api/v1/expenses/policy") {
        if (policyGate) await policyGate;
        return answer(200, POLICY);
      }
      if (url.pathname === "/api/v1/expenses/read") return answer(200, { fields: { merchant: "Read Shop", amount: "9.99" }, filled: ["merchant", "amount"], error: null });
      if (url.pathname === "/api/v1/expenses/reading") return answer(200, { api_key_set: true, model: "model-x", base_url: null });
      if (url.pathname === "/api/v1/expenses/reading/models") return answer(200, { models: [], default: "model-x" });
      if (url.pathname === "/api/v1/expenses/reading/test") return answer(200, { ok: false, code: "invalid_key" });
      if (url.pathname === "/api/v1/expenses" && method === "GET" && url.searchParams.has("month")) return answer(200, { items: [], next_cursor: null, totals: [] });
      if (url.pathname === "/api/v1/expenses" && method === "GET") return answer(200, { items: listed.map((item) => ({ ...item, receipts })), next_cursor: null, totals: [{ currency: "USD", amount: "12.50", count: 1 }] });
      if (url.pathname === "/api/v1/people/p-9") return answer(200, { id: "p-9", name: "Looked Up", email: "lu@example.com", photo_url: null });
      if (url.pathname.startsWith("/api/v1/people/")) return answer(404, { error: { code: "not_found", message: "Not found" } });
      if (url.pathname.startsWith("/api/v1/expenses/e1/receipts/") && method === "DELETE") return { status: 204, contentType: "application/json", body: new Uint8Array() };
      if (url.pathname === "/api/v1/expenses/e1" && method === "DELETE") return { status: 204, contentType: "application/json", body: new Uint8Array() };
      if (url.pathname === "/api/v1/expenses/e1" && method === "PATCH") return patchAnswer ? answer(patchAnswer.status, patchAnswer.body) : answer(200, { ...ITEM, receipts });
      return answer(404, { error: { code: "not_found", message: "Not found" } });
    },
  };
  useTransport(transport);
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
async function until<T>(find: () => T | null | undefined | false, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 3000)}`);
    await wait(20);
  }
}

async function render(me: typeof ADMIN = ADMIN, at = "/expenses"): Promise<void> {
  install();
  window.history.replaceState(null, "", at);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={me} onSignOut={async () => undefined}>
            <ExpensesPage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
}

afterEach(() => {
  receipts = [];
  listed = [ITEM];
  patchAnswer = null;
  policyGate = null;
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const file = (name: string, size?: number) => {
  const f = new File(["hello"], name, { type: "image/png" });
  if (size !== undefined) Object.defineProperty(f, "size", { value: size });
  return f;
};

async function drop(files: File[]) {
  const zone = await until(() => document.querySelector("[data-testid=drop-zone]"), "drop zone");
  await act(async () => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files } });
    zone.dispatchEvent(event);
  });
  await wait(50);
}

const click = (element: Element) => act(async () => (element as HTMLElement).click());
/** The label text of the field a control belongs to, without its mark. */
const fieldName = (control: Element) => control.closest(".ui-field")?.querySelector(".ui-field__label")?.firstChild?.textContent;
/** Each label of the admin tabs' fields, with the Required or Optional beside it. */
const sectionMarks = () =>
  [...document.querySelectorAll(".exp-section .ui-field__label")].map((label) => [label.firstChild?.textContent, label.querySelector(".ui-field__mark")?.textContent]);
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) ?? null;

describe("expenses page", () => {
  it("renders the list and the totals per currency", async () => {
    await render();
    await until(() => document.body.textContent?.includes("Example Cafe"), "row");
    // Money and dates go through the shared formatters, the same as the ERP pages.
    expect(document.querySelector("[data-testid=totals]")?.textContent).toBe("Total $12.50, 1 expense");
    expect(document.body.textContent).toContain("Dec 1");
    expect(document.body.textContent).not.toContain("2026-12-01");
    // Empty filters are left out of the query: the server refuses an empty status.
    const list = calls.find((c) => c.path === "/api/v1/expenses" && c.method === "GET");
    expect(list?.search).not.toMatch(/(person|category|status|month)=/);
    expect(document.body.textContent).toContain("Over limit");
  });

  it("makes one draft per dropped file, each read", async () => {
    await render();
    await drop([file("a.png"), file("b.png")]);
    await until(() => document.querySelector("dialog .exp-form"), "first draft");
    expect(calls.filter((c) => c.path === "/api/v1/expenses/read")).toHaveLength(2);
    expect(document.body.textContent).toContain("Read from receipt");
    expect(document.body.textContent).toContain("receipt 1 of 2");
    await act(async () => button("Skip")?.click());
    await wait(30);
    expect(document.body.textContent).toContain("receipt 2 of 2");
  });

  it("keeps a HEIC the browser cannot convert and does not try to read it", async () => {
    await render();
    await drop([new File(["heic bytes"], "photo.heic", { type: "image/heic" })]);
    await until(() => document.querySelector("dialog .exp-form"), "draft");
    await wait(30);
    expect(calls.some((c) => c.path === "/api/v1/expenses/read")).toBe(false);
    expect(document.body.textContent).toContain("This photo type cannot be read automatically, fill in the details.");
    expect(document.body.textContent).toContain("photo.heic");
  });

  it("converts a HEIC the browser can decode to JPEG and reads that", async () => {
    const g = globalThis as { createImageBitmap?: unknown };
    const had = g.createImageBitmap;
    const proto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
    const toBlob = proto.toBlob;
    const getContext = proto.getContext;
    g.createImageBitmap = async () => ({ width: 2, height: 2, close: () => undefined });
    proto.getContext = () => ({ drawImage: () => undefined });
    proto.toBlob = (done: (b: Blob) => void) => done(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" }));
    try {
      await render();
      await drop([new File(["heic bytes"], "photo.HEIC", { type: "image/heic" })]);
      await until(() => calls.find((c) => c.path === "/api/v1/expenses/read"), "read");
      const read = calls.find((c) => c.path === "/api/v1/expenses/read")?.body as { name: string; content_type: string };
      expect(read.name).toBe("photo.jpg");
      expect(read.content_type).toBe("image/jpeg");
    } finally {
      g.createImageBitmap = had;
      proto.toBlob = toBlob;
      proto.getContext = getContext;
    }
  });

  it("picks receipts with a kit button; the raw file control is hidden", async () => {
    await render();
    const pick = await until(() => button("Choose receipts"), "choose button");
    const input = document.querySelector<HTMLInputElement>("[data-testid=drop-zone] input[type=file]");
    expect(input?.className).toContain("ui-visually-hidden");
    expect(input?.accept).toContain(".heic");
    let opened = false;
    input?.addEventListener("click", (e) => {
      opened = true;
      e.preventDefault();
    });
    await act(async () => pick.click());
    expect(opened).toBe(true);
  });

  it("refuses a file over 20 MiB", async () => {
    await render();
    await drop([file("big.png", 21 * 1024 * 1024)]);
    expect(document.body.textContent).toContain("big.png");
    expect(document.body.textContent).toContain("20 MiB");
    expect(calls.some((c) => c.path === "/api/v1/expenses/read")).toBe(false);
  });

  it("says when no expense matches the filters and clears them", async () => {
    await render();
    await until(() => document.body.textContent?.includes("Example Cafe"), "row");
    const month = document.querySelector<HTMLSelectElement>('select[aria-label="Month"]') as HTMLSelectElement;
    const value = [...month.options].map((o) => o.value).find((v) => v !== "") as string;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(month, value);
      month.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(calls.some((c) => c.search.includes(`month=${value}`))).toBe(true);
    await until(() => document.querySelector(".ui-empty__title")?.textContent === "No expenses match", "the filtered empty state");
    await click(button("Clear filters") as Element);
    await until(() => document.body.textContent?.includes("Example Cafe"), "row again");
    expect(document.querySelector(".ui-empty__title")).toBeNull();
  });

  it("lists months by name, keeps an older picked month, and asks the server by YYYY-MM", () => {
    const options = monthOptions("2023-04", new Date(2026, 11, 20));
    expect(options[0]).toEqual({ value: "", label: "All months" });
    expect(options[1]?.value).toBe("2026-12");
    expect(options[24]?.value).toBe("2025-01");
    expect(options.at(-1)?.value).toBe("2023-04");
    expect(options).toHaveLength(26);
  });

  it("deletes a receipt only after asking", async () => {
    receipts = [{ id: "r1", expense_id: "e1", name: "cafe.png", content_type: "image/png", size: 5, created_at: "2026-12-01T00:00:00Z" }];
    await render();
    await click(await until(() => document.querySelector('[aria-label="Edit Example Cafe"]'), "edit"));
    await click(await until(() => document.querySelector('[aria-label="Delete receipt cafe.png"]'), "delete receipt"));
    const confirm = await until(() => document.querySelector('dialog[role="alertdialog"][open]'), "confirm");
    expect(confirm.querySelector("h2")?.textContent).toBe("Delete this receipt?");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await click(await until(() => button("Delete receipt"), "confirm button"));
    await until(() => !document.querySelector('[aria-label="Delete receipt cafe.png"]'), "receipt gone");
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/api/v1/expenses/e1/receipts/r1"]);
  });

  it("says the merchant was saved after saving an expense", async () => {
    await render();
    await click(await until(() => document.querySelector('[aria-label="Edit Example Cafe"]'), "edit"));
    await click(await until(() => button("Save"), "save button"));
    await until(() => document.body.textContent?.includes("Example Cafe saved"), "saved toast");
    expect(calls.some((c) => c.method === "PATCH" && c.path === "/api/v1/expenses/e1")).toBe(true);
  });

  it("says the merchant was deleted after deleting an expense", async () => {
    await render();
    await click(await until(() => document.querySelector('[aria-label="Delete Example Cafe"]'), "delete"));
    await click(await until(() => button("Delete"), "confirm button"));
    await until(() => document.body.textContent?.includes("Example Cafe was deleted"), "deleted toast");
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/api/v1/expenses/e1"]);
  });

  it("puts the server's field errors on their fields and says so at the top", async () => {
    patchAnswer = { status: 400, body: { error: { code: "invalid_currency", message: "currency must be a 3 letter ISO 4217 code", fields: { currency: "Use a 3 letter code." } } } };
    await render();
    await click(await until(() => document.querySelector('[aria-label="Edit Example Cafe"]'), "edit"));
    await click(await until(() => button("Save"), "save button"));
    const dialog = await until(() => document.querySelector("dialog[open]"), "form");
    await until(() => dialog.textContent?.includes("Use a 3 letter code."), "field error");
    const top = dialog.querySelector(".exp-form > [role=alert]");
    expect(top?.textContent).toBe("Check the fields marked below.");
  });

  it("asks for the amount as a number on the Amount field", async () => {
    await render();
    await click(await until(() => button("Add manually"), "add"));
    const dialog = await until(() => document.querySelector("dialog[open]"), "form");
    const amount = [...dialog.querySelectorAll(".ui-field")].find((f) => f.textContent?.startsWith("Amount"));
    const input = amount?.querySelector("input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "12,50");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(await until(() => button("Save"), "save"));
    await until(() => amount?.textContent?.includes("Enter the amount as a number, such as 12.50."), "amount error");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("marks every field of the expense form Required or Optional, and only the required controls are required", async () => {
    await render();
    await click(await until(() => button("Add manually"), "add"));
    const dialog = await until(() => document.querySelector("dialog[open]"), "form");
    expect(unmarkedFields(dialog)).toEqual([]);
    const marks = [...dialog.querySelectorAll(".ui-field__label")].map((label) => [label.firstChild?.textContent, label.querySelector(".ui-field__mark")?.textContent]);
    expect(Object.fromEntries(marks)).toEqual({
      Person: "Optional",
      Date: "Required",
      Merchant: "Optional",
      Amount: "Required",
      Currency: "Required",
      Category: "Optional",
      "Payment method": "Optional",
      Purpose: "Optional",
      Notes: "Optional",
      Status: "Optional",
    });
    expect(dialog.querySelector(".ui-check .ui-field__mark")?.textContent).toBe("Optional");
    expect([...dialog.querySelectorAll("[required]")].map(fieldName)).toEqual(["Date", "Amount", "Currency"]);
  });

  it("names a person the directory does not have Unknown person, never by id", async () => {
    listed = [{ ...ITEM, person_id: "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d9" }];
    await render();
    await until(() => document.body.textContent?.includes("Unknown person"), "unknown person");
    expect(document.body.textContent).not.toContain("0193a8c4");
  });

  it("gives a member no person picker or filter, and only View on a reimbursed expense", async () => {
    listed = [{ ...ITEM, person_id: "p-2", status: "reimbursed" }];
    await render(MEMBER);
    await until(() => document.querySelector('[aria-label="View Example Cafe"]'), "view");
    expect(document.querySelector('[aria-label="Edit Example Cafe"]')).toBeNull();
    expect(document.querySelector('[aria-label="Delete Example Cafe"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Filter by person");
    expect([...document.querySelectorAll("[role=tab]")].map((t) => t.textContent)).toEqual(["Expenses", "Import and export"]);
    await click(document.querySelector('[aria-label="View Example Cafe"]') as Element);
    const dialog = await until(() => document.querySelector("dialog[open]"), "view panel");
    expect(dialog.textContent).toContain("only an admin can change it");
    expect(dialog.querySelector<HTMLFieldSetElement>("fieldset")?.disabled).toBe(true);
    expect(button("Save")).toBeNull();
    await click(await until(() => button("Add manually"), "add"));
    const form = await until(() => [...document.querySelectorAll("dialog[open]")].find((d) => d.textContent?.includes("Add expense")), "add form");
    expect([...form.querySelectorAll(".ui-field__label")].map((l) => l.firstChild?.textContent)).not.toContain("Person");
  });

  it("gives a person with read access only no way to add, change or delete", async () => {
    await render(READER);
    await until(() => document.querySelector('[aria-label="View Example Cafe"]'), "view");
    expect(document.querySelector("[data-testid=drop-zone]")).toBeNull();
    expect(button("Add manually")).toBeNull();
    expect(document.querySelector('[aria-label="Delete Example Cafe"]')).toBeNull();
  });

  it("asks the policy and the list at once: the list does not wait for the policy", async () => {
    let open: (() => void) | undefined;
    policyGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await render();
    await until(() => calls.some((c) => c.path === "/api/v1/expenses" && c.method === "GET") && calls.some((c) => c.path === "/api/v1/expenses/policy"), "both requests");
    await until(() => document.body.textContent?.includes("Example Cafe"), "rows before the policy answers");
    open?.();
    await wait(30);
  });

  it("uses the person name the server sends and does no directory lookup for it", async () => {
    listed = [{ ...ITEM, person_id: "p-7", person_name: "Named By Server" }, { ...ITEM, id: "e2", person_id: "p-8", person_name: null }];
    await render();
    await until(() => document.body.textContent?.includes("Named By Server"), "name");
    expect(document.body.textContent).toContain("Unknown person");
    expect(calls.some((c) => c.path.startsWith("/api/v1/people/"))).toBe(false);
  });

  it("falls back to the directory when the server sends no person name", async () => {
    listed = [{ ...ITEM, person_id: "p-9" }];
    await render();
    await until(() => document.body.textContent?.includes("Looked Up"), "looked-up name");
    expect(calls.filter((c) => c.path === "/api/v1/people/p-9")).toHaveLength(1);
  });

  it("says No category, muted, for an expense without one", async () => {
    listed = [{ ...ITEM, category: null }];
    await render();
    const cell = await until(() => [...document.querySelectorAll(".exp-muted")].find((e) => e.textContent === "No category"), "No category");
    expect(cell).toBeTruthy();
  });

  it("has no inline page description, like the other modules", async () => {
    await render();
    await until(() => document.querySelector(".ui-page-header"), "header");
    expect(document.querySelector(".ui-page-header__description")).toBeNull();
  });

  it("picks the currency from common codes, with the policy and current codes added, and takes another code", async () => {
    listed = [{ ...ITEM, currency: "SEK" }];
    await render();
    await click(await until(() => document.querySelector('[aria-label="Edit Example Cafe"]'), "edit"));
    const dialog = await until(() => document.querySelector("dialog[open]"), "form");
    const field = [...dialog.querySelectorAll(".ui-field")].find((f) => f.querySelector(".ui-field__label")?.textContent?.startsWith("Currency")) as Element;
    const select = field.querySelector("select") as HTMLSelectElement;
    const values = [...select.options].map((o) => o.value);
    const other = values.at(-1) as string;
    expect(values.slice(0, 8)).toEqual(["USD", "EUR", "GBP", "CAD", "MXN", "JPY", "CHF", "AUD"]);
    expect(values).toContain("SEK");
    expect(select.value).toBe("SEK");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, other);
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const box = await until(() => field.querySelector<HTMLInputElement>("input"), "code box");
    expect(field.textContent).toContain("3-letter code, such as USD");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(box, "nok");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(await until(() => button("Save"), "save"));
    await until(() => calls.some((c) => c.method === "PATCH"), "patch");
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.body).toMatchObject({ currency: "NOK" });
  });

  it("labels the policy columns and every category box, and asks before deleting a category", async () => {
    await render();
    await click(await until(() => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent === "Policies"), "policies tab"));
    await until(() => document.querySelector(".exp-cat--head"), "column headers");
    expect(document.querySelector(".exp-cat--head")?.textContent).toContain("Limit (USD)");
    expect(document.querySelector('[aria-label="Category 1 limit in USD"]')).not.toBeNull();
    await click(await until(() => document.querySelector('[aria-label="Delete Travel"]'), "trash"));
    const confirm = await until(() => document.querySelector('dialog[role="alertdialog"][open]'), "confirm");
    expect(confirm.querySelector("h2")?.textContent).toBe("Delete this category?");
    expect(document.querySelector('[aria-label="Category 1 name"]')).not.toBeNull();
    await click(await until(() => button("Delete category"), "confirm button"));
    await until(() => !document.querySelector('[aria-label="Category 1 name"]'), "category gone");
  });

  it("marks the policy and settings fields like the form's, and requires the default currency", async () => {
    await render();
    const open = async (name: string) => {
      const tab = await until(() => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent === name), `${name} tab`);
      await act(async () => tab.click());
    };
    await open("Policies");
    await until(() => document.querySelector(".exp-section"), "policies");
    expect(Object.fromEntries(sectionMarks())).toEqual({ "Default currency": "Required", "Receipt required above": "Optional" });
    // The default currency is the same select of codes as the expense form, not free text.
    const select = document.querySelector<HTMLSelectElement>(".exp-section select");
    expect(select?.required).toBe(true);
    expect(select?.value).toBe(POLICY.currency);
    expect([...(select?.options ?? [])].map((o) => o.value)).toContain("EUR");
    expect(document.querySelector(".exp-section input[maxlength='3']")).toBeNull();
    await open("Settings");
    await until(() => document.body.textContent?.includes("Receipt reading"), "settings");
    expect(Object.fromEntries(sectionMarks())).toEqual({ "Receipt reading key": "Optional", Model: "Optional", "API base URL": "Optional" });
  });

  it("says in plain words why a key test failed, never the server's code", async () => {
    await render();
    const tab = await until(() => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent === "Settings"), "settings tab");
    await act(async () => tab.click());
    await click(await until(() => button("Test key"), "test button"));
    const status = await until(() => document.querySelector('.exp-section [role="status"]'), "test result");
    expect(status.textContent).toBe("The key was refused. Check that it was pasted whole and is still active.");
    expect(document.body.textContent).not.toContain("invalid_key");
  });

  it("never shows the key in settings", async () => {
    await render();
    const tab = await until(() => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent === "Settings"), "settings tab");
    await act(async () => tab.click());
    await until(() => document.body.textContent?.includes("Set"), "settings");
    await wait(50);
    expect(document.querySelector("input[type=password]")).toBeNull();
    expect(button("Replace")).not.toBeNull();
    expect(document.body.textContent).toContain("Receipt reading key");
    expect(document.body.textContent).toContain("Without a key, you type the details yourself");
    expect(document.body.textContent).not.toContain("Anthropic");
    expect(document.body.innerHTML).not.toContain("sk-");
  });

  it("puts each tab on its own path and Back returns to the previous tab", async () => {
    await render();
    await click(await until(() => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent === "Policies"), "policies tab"));
    expect(window.location.pathname).toBe("/expenses/policies");
    await click([...document.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent === "Import and export") as HTMLElement);
    expect(window.location.pathname).toBe("/expenses/tools");
    await act(async () => {
      window.history.back();
      await wait(50);
    });
    expect(window.location.pathname).toBe("/expenses/policies");
    await until(() => document.querySelector(".exp-section"), "policies");
  });

  it("opens Policies from a deep link for an admin", async () => {
    await render(ADMIN, "/expenses/policies");
    await until(() => document.querySelector(".exp-section"), "policies");
    expect(document.querySelector("[role=tab][aria-selected=true]")?.textContent).toBe("Policies");
  });

  it("sends a member on an admin tab, or an unknown tab, to the list", async () => {
    await render(MEMBER, "/expenses/policies");
    await until(() => document.querySelector("[data-testid=drop-zone]"), "list");
    expect(window.location.pathname).toBe("/expenses");
    await act(async () => {
      window.history.pushState(null, "", "/expenses/nope");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await until(() => window.location.pathname === "/expenses" || null, "list path");
  });
});
