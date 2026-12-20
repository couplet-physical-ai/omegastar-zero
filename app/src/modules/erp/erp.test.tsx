// @vitest-environment happy-dom
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { type Transport, webTransport } from "../../api/transport";
import { forgetGates } from "../../shell/gate";
import type { ServerModule } from "../../shell/nav";
import { RouterProvider } from "../../shell/router";
import { type Me, SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { fieldError, storedDrafts, unmarkedFields } from "../../ui/form/testing";
import { createFakeErp, type FakeErp } from "./fake";
import ErpPage from "./index";
import { actionsFor } from "./detail";
import { pastTense } from "./approvals";
import { targetFromAddress } from "./links";
import type { ErpInfo } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const answer = (status: number, data: unknown) => ({ status, contentType: "application/json", body: encode(data) });
const ERP_ON: ServerModule[] = [{ id: "erp", name: "ERP", enabled: true, kind: "service" }];

function transport(fake: FakeErp, modules: ServerModule[], override?: (method: string, path: string) => { status: number; body: unknown } | null): Transport {
  return {
    ...webTransport,
    request: async (method, path, _headers, body) => {
      const url = new URL(path, "http://app.test");
      const forced = override?.(method, url.pathname);
      if (forced) return answer(forced.status, forced.body);
      if (url.pathname === "/api/modules") return answer(200, { items: modules });
      if (url.pathname === "/api/v1/mentions/search") return answer(200, { items: [{ kind: "doc", id: "pg-9", label: "Calder supply agreement", detail: "Procurement" }] });
      if (url.pathname.startsWith("/api/v1/erp")) {
        const parsed = body?.length ? JSON.parse(new TextDecoder().decode(body)) : undefined;
        const result = fake.handle(method, url.pathname, url.searchParams, parsed);
        if (result.status === 204) return { status: 204, contentType: "", body: new Uint8Array() };
        return answer(result.status, result.body);
      }
      return answer(404, { error: { code: "not_found", message: "Not found" } });
    },
  };
}

const ADMIN: Me = { id: "p-1", email: "alice@example.com", name: "Alice Test", roles: ["admin"], permissions: [], photo_url: null };
const MEMBER = { ...ADMIN, roles: ["member"] };

let root: Root | null = null;

async function render(path: string, me = ADMIN): Promise<HTMLElement> {
  window.history.replaceState(null, "", path);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={me} onSignOut={async () => undefined}>
            <ErpPage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return host;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until<T>(find: () => T | null | undefined | false, what: string, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 3000)}`);
    await wait(20);
  }
}

const byText = (selector: string, text: string | RegExp, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLElement>(selector)].find((element) =>
    typeof text === "string" ? element.textContent?.trim() === text : text.test(element.textContent ?? ""),
  ) ?? null;

async function click(element: Element) {
  await act(async () => (element as HTMLElement).click());
  await wait(10);
}

async function focus(element: HTMLElement) {
  await act(async () => element.focus());
}

async function press(element: Element, key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
  await wait(10);
}

async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(10);
}

/** The visible text of a control's label, its Required or Optional mark included. */
const labelText = (control: Element | null) => (control ? document.querySelector(`label[for="${CSS.escape(control.id)}"]`)?.textContent : null);

const rows = () => [...document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key]")];
const dialog = () => document.querySelector<HTMLDialogElement>("dialog[open]");

async function violations(scope: Element) {
  const result = await axe.run(scope, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`);
}

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}

function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

let fake: FakeErp;

beforeEach(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = showModal;
    HTMLDialogElement.prototype.close = closeDialog;
  }
  sessionStorage.clear();
  forgetGates();
  fake = createFakeErp({ today: new Date().toISOString().slice(0, 10) });
  useTransport(transport(fake, ERP_ON));
});

afterEach(() => {
  useTransport(webTransport);
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("ERP is not installed yet", () => {
  it("gives admins Install ERP, the terminal steps folded, and members someone to ask", async () => {
    useTransport(transport(fake, []));
    const host = await render("/erp");
    await until(() => byText("h2", "ERP is not installed yet"), "setup title");
    expect(host.querySelector(".ui-page-header__title")?.textContent).toBe("ERP");
    expect(byText("button", "Install ERP")).not.toBeNull();
    expect(byText("details summary", "From a terminal")).not.toBeNull();
    expect(host.querySelector("details")?.open).toBe(false);
    expect(host.textContent).toContain("omzero erp admin-install");
    expect(host.textContent).not.toMatch(/ERPNext/);
    expect(await violations(host)).toEqual([]);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const member = await render("/erp", MEMBER);
    await until(() => byText("h2", "ERP is not installed yet"), "member setup title");
    expect(member.textContent).toContain("Ask an admin to install it.");
    expect(byText("button", "Install ERP")).toBeNull();
    expect(member.textContent).not.toContain("omzero erp admin-install");
  });

  it("installs from a titled dialog that asks for the company name", async () => {
    const notInstalled = { status: 404, body: { error: { code: "erp_not_installed", message: "the ERP is not installed" } } };
    const sent: unknown[] = [];
    let started = false;
    const inner = transport(fake, ERP_ON, (_m, path) => (path === "/api/v1/erp/info" ? (started ? { status: 200, body: { ...fake.info, configured: false, status: "installing" } } : notInstalled) : null));
    useTransport({
      ...inner,
      request: (method, path, headers, body) => {
        if (method === "POST" && path === "/api/v1/erp/admin/install") {
          sent.push(JSON.parse(new TextDecoder().decode(body)));
          started = true;
          return Promise.resolve(answer(202, { phase: "installing" }));
        }
        return inner.request(method, path, headers, body);
      },
    });
    await render("/erp");
    await click(await until(() => byText("button", "Install ERP"), "install button"));
    const open = await until(dialog, "the dialog");
    expect(open.querySelector("h2")?.textContent).toBe("Install ERP");
    await click(byText("button", "Install", open) as Element);
    expect(sent).toEqual([]);
    await type(open.querySelector("input[name=name]") as HTMLInputElement, "Example Supply Co");
    await click(byText("button", "Install", open) as Element);
    await until(() => sent.length === 1, "the install call");
    expect(sent[0]).toEqual({ company: { name: "Example Supply Co" } });
    await until(() => byText("h2", "ERP is being installed…"), "installing");
    expect(dialog()).toBeNull();
  });

  it("reads 404 erp_not_installed from erp.info as not installed, and any other 404 as an error", async () => {
    const notInstalled = { status: 404, body: { error: { code: "erp_not_installed", message: "the ERP is not installed" } } };
    useTransport(transport(fake, ERP_ON, (_m, path) => (path === "/api/v1/erp/info" ? notInstalled : null)));
    const host = await render("/erp");
    await until(() => byText("h2", "ERP is not installed yet"), "not installed");
    expect(host.textContent).toContain("omzero erp admin-install");
    act(() => root?.unmount());
    document.body.innerHTML = "";

    const gone = { status: 404, body: { error: { code: "not_found", message: "Not found" } } };
    useTransport(transport(fake, ERP_ON, (_m, path) => (path === "/api/v1/erp/info" ? gone : null)));
    await render("/erp");
    await until(() => byText("[role=alert] span", /^ERP could not be loaded/), "other 404");
  });

  it("explains a module that is off, still installing, or not answering", async () => {
    useTransport(transport(fake, [{ id: "erp", name: "ERP", enabled: false, kind: "service" }]));
    await render("/erp");
    await until(() => byText("h2", "ERP is turned off"), "off");
    act(() => root?.unmount());
    document.body.innerHTML = "";

    useTransport(transport(fake, ERP_ON, (_m, path) => (path === "/api/v1/erp/info" ? { status: 200, body: { ...fake.info, configured: false, status: "installing" } } : null)));
    await render("/erp");
    await until(() => byText("h2", "ERP is being installed…"), "installing");
    act(() => root?.unmount());
    document.body.innerHTML = "";

    useTransport(transport(fake, ERP_ON, (_m, path) => (path === "/api/v1/erp/info" ? { status: 502, body: { error: { code: "erp_unavailable", message: "down" } } } : null)));
    await render("/erp");
    await until(() => byText("h2", "ERP does not answer"), "unreachable");
    act(() => root?.unmount());
    document.body.innerHTML = "";

    useTransport(transport(fake, ERP_ON, (_m, path) => (path === "/api/v1/erp/info" ? { status: 403, body: { error: { code: "forbidden", message: "no" } } } : null)));
    await render("/erp");
    await until(() => byText(".ui-empty__title", "You have no access to ERP yet"), "denied");
    expect(document.body.textContent).toContain("Ask an admin to give you a Purchase, Accounts or Approver role in Access.");
  });
});

/** Holds erp.info until `open`, then answers it with `reply` (or the fake's own answer); records each path. */
function holdInfo(reply?: { status: number; body: unknown }) {
  const inner = transport(fake, ERP_ON);
  const asked: string[] = [];
  const gate: { open: () => void } = { open: () => undefined };
  const held = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  useTransport({
    ...inner,
    request: async (method, path, headers, body) => {
      const bare = path.split("?")[0] ?? path;
      asked.push(bare);
      if (bare === "/api/v1/erp/info") {
        await held;
        if (reply) return answer(reply.status, reply.body);
      }
      return inner.request(method, path, headers, body);
    },
  });
  return { asked, open: () => act(async () => gate.open()) };
}

async function firstVisit(me = ADMIN) {
  await render("/erp/bills", me);
  await until(() => rows().length === 4, "the first visit's rows");
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
}

/** Watches the page from now on; `seen()` says whether `text` was ever on it. */
function watchFor(text: string) {
  let seen = document.body.textContent?.includes(text) ?? false;
  const observer = new MutationObserver(() => {
    if (document.body.textContent?.includes(text)) seen = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return {
    seen: () => {
      observer.disconnect();
      return seen;
    },
  };
}

describe("a second visit in the session", () => {
  it("paints the ERP frame with skeletons at once, never the last visit's company, then this visit's info and list", async () => {
    await firstVisit();
    const held = holdInfo();
    const company = watchFor("Example Works");
    await render("/erp/bills");
    expect(document.querySelector(".ui-page-header__title")?.textContent).toBe("ERP");
    expect(document.querySelector(".erp-skeleton")).not.toBeNull();
    expect(document.body.textContent).not.toContain("Example Works");
    expect(rows()).toHaveLength(0);
    expect(held.asked).toContain("/api/v1/erp/info");
    expect(company.seen()).toBe(false);
    await held.open();
    await until(() => rows().length === 4, "rows from this visit's info");
    expect(document.body.textContent).toContain("Example Works");
  });

  it("switches to what info now says: being installed, not installed, or no access", async () => {
    const states: [{ status: number; body: unknown }, string][] = [
      [{ status: 200, body: { ...fake.info, configured: false, status: "installing" } }, "ERP is being installed…"],
      [{ status: 404, body: { error: { code: "erp_not_installed", message: "the ERP is not installed" } } }, "ERP is not installed yet"],
      [{ status: 403, body: { error: { code: "forbidden", message: "no" } } }, "You have no access to ERP yet"],
    ];
    for (const [reply, title] of states) {
      useTransport(transport(fake, ERP_ON));
      await firstVisit();
      const held = holdInfo(reply);
      const company = watchFor("Example Works");
      await render("/erp/bills");
      expect(document.querySelector(".erp-skeleton")).not.toBeNull();
      await held.open();
      await until(() => byText("h2", title), title);
      expect(company.seen()).toBe(false);
      act(() => root?.unmount());
      root = null;
      document.body.innerHTML = "";
    }
  });

  it("lands on no access after the grant is revoked, without showing the last visit's data", async () => {
    await firstVisit();
    // The grant is gone: every ERP call now answers 403.
    useTransport(transport(fake, ERP_ON, (_m, path) => (path.startsWith("/api/v1/erp/") ? { status: 403, body: { error: { code: "forbidden", message: "no" } } } : null)));
    const company = watchFor("Example Works");
    await render("/erp/bills");
    await until(() => byText(".ui-empty__title", "You have no access to ERP yet"), "no access");
    expect(company.seen()).toBe(false);
    expect(rows()).toHaveLength(0);
  });

  it("shows the off screen, and no data, when ERP was turned off between visits", async () => {
    await firstVisit();
    useTransport(transport(fake, [{ id: "erp", name: "ERP", enabled: false, kind: "service" }]));
    const company = watchFor("Example Works");
    await render("/erp/bills");
    await until(() => byText("h2", "ERP is turned off"), "off");
    expect(company.seen()).toBe(false);
    expect(rows()).toHaveLength(0);
  });
});

describe("the workspace", () => {
  it("opens on the approvals queue when something waits, with counts on the tabs", async () => {
    const host = await render("/erp");
    await until(() => window.location.pathname === "/erp/approvals", "redirect");
    const tabs = [...host.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    expect(tabs).toEqual(["Approvals (2)", "Purchase orders (5)", "Bills (4)", "Invoices (2)", "Payments (2)", "Suppliers (5)", "Customers", "Items (6)", "Reports"]);
    await until(() => byText(".erp-approval__title", /Mesa Logistics/), "approval row");
    expect(host.textContent).toContain("Open in ERPNext");
    expect(host.textContent).toContain("omzero erp approvals-list");
  });

  it("walks a list by keyboard, opens the detail and gives focus back on Escape", async () => {
    await render("/erp/bills");
    await until(() => rows().length === 4, "bill rows");
    const first = rows()[0];
    if (!first) throw new Error("no rows");
    expect(rows().map((row) => row.tabIndex)).toEqual([0, -1, -1, -1]);
    await focus(first);
    await press(first, "ArrowDown");
    expect(document.activeElement).toBe(rows()[1]);
    await press(rows()[1] as Element, "End");
    expect(document.activeElement).toBe(rows()[3]);
    await press(rows()[3] as Element, "Home");
    expect(document.activeElement).toBe(rows()[0]);
    await press(rows()[0] as Element, "ArrowUp");
    expect(document.activeElement).toBe(rows()[0]);
    await press(rows()[1] as Element, "ArrowDown");
    const key = rows()[2]?.dataset.rowKey ?? "";
    await press(rows()[2] as Element, "Enter");
    await until(() => window.location.pathname === `/erp/bills/${key}`, "detail route");
    const heading = await until(() => document.querySelector<HTMLElement>("#erp-panel-title"), "panel title");
    await until(() => document.activeElement === heading, "focus on the panel title");
    expect(heading.textContent).toContain(key);
    await until(() => byText(".erp-section__title", "Details"), "details");
    expect(document.querySelector("aside")?.textContent).toContain("Open in ERPNext");
    await press(heading, "Escape");
    await until(() => window.location.pathname === "/erp/bills", "back to the list");
    await until(() => document.activeElement === rows().find((row) => row.dataset.rowKey === key), "focus back on the row");
  });

  it("filters with chips and shows the matching CLI command", async () => {
    const host = await render("/erp/bills");
    await until(() => rows().length === 4, "rows");
    const chip = byText("button.ui-chip", "Unpaid");
    if (!chip) throw new Error("no chip");
    await click(chip);
    await until(() => rows().length === 1, "filtered rows");
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("omzero erp bills-list --status unpaid");
    expect(host.textContent).toContain("erp_bills_list");
    // the command and the agent tool stay folded under one quiet line until someone opens it
    const fold = host.querySelector<HTMLDetailsElement>("details.ui-from-code");
    expect(fold?.open).toBe(false);
    expect(fold?.querySelector("summary")?.textContent).toBe("Use from a terminal or an agent");
    expect(fold?.textContent).toContain("omzero erp bills-list --status unpaid");
    await click(byText("button.ui-chip", "Paid") as Element);
    await until(() => rows().length === 2, "paid rows");
    await click(byText("button.ui-chip", "Overdue") as Element);
    await until(() => byText(".ui-empty__title", "No overdue bills"), "empty filter");
    await click(byText("button", "Show all bills") as Element);
    await until(() => rows().length === 4, "all rows again");
  });

  it("has no axe violations with the detail panel open", async () => {
    const host = await render("/erp/bills/ACC-PINV-2026-00003");
    await until(() => byText(".erp-link__title", "Pay Calder before Jan 15"), "links");
    await until(() => rows().length === 4, "rows");
    expect(await violations(host)).toEqual([]);
  });
});

describe("forms", () => {
  it("creates a supplier and shows the server's field errors inline", async () => {
    await render("/erp/suppliers");
    await until(() => rows().length === 5, "rows");
    await click(byText("button", "New supplier") as Element);
    const open = await until(dialog, "dialog");
    await until(() => document.activeElement?.tagName === "INPUT", "first field focused");
    const name = open.querySelector<HTMLInputElement>("input");
    if (!name) throw new Error("no name field");
    expect(document.activeElement).toBe(name);
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(labelText(name)).toBe("NameRequired");
    expect(name.getAttribute("aria-required")).toBe("true");
    expect(labelText(open.querySelector('[name="email"]'))).toBe("Billing emailOptional");
    await click(byText("button", "Add supplier") as Element);
    await until(() => name.getAttribute("aria-invalid") === "true", "client check");
    expect(fieldError(name)).toBe("Name is required.");
    expect(fake.calls.some((call) => call.method === "POST")).toBe(false);
    expect(await violations(open)).toEqual([]);
    await type(name, "Mesa Logistics");
    await click(byText("button", "Add supplier") as Element);
    await until(() => fieldError(name) === "Mesa Logistics already exists.", "server error on the name");
    expect(name.value).toBe("Mesa Logistics");
    await type(name, "Pinecrest Fasteners");
    await click(byText("button", "Add supplier") as Element);
    await until(() => window.location.pathname === "/erp/suppliers/Pinecrest%20Fasteners", "opened the new supplier");
    expect(dialog()).toBeNull();
  });

  it("puts server errors for item codes on the field and focuses it", async () => {
    await render("/erp/items");
    await until(() => rows().length === 6, "rows");
    await click(byText("button", "New item") as Element);
    const open = await until(dialog, "dialog");
    const [code, name] = [...open.querySelectorAll<HTMLInputElement>("input")];
    if (!code || !name) throw new Error("no fields");
    await until(() => document.activeElement === code, "focus on the code as the dialog opens");
    expect(unmarkedFields(document.body)).toEqual([]);
    await type(code, "VLV-DN50");
    await type(name, "Another valve");
    await click(byText("button", "Add item") as Element);
    await until(() => code.getAttribute("aria-invalid") === "true", "server field error");
    expect(open.textContent).toContain("Item VLV-DN50 already exists.");
    await until(() => document.activeElement === code, "focus on the code");
    expect(fieldError(code)).toBe("Item VLV-DN50 already exists.");
    expect(name.value).toBe("Another valve");
  });

  it("drafts a bill from a purchase order, submits it after a confirm and pays it", async () => {
    await render("/erp/purchase-orders");
    await until(() => rows().length === 5, "rows");
    await click(byText("button", "New purchase order") as Element);
    const open = await until(dialog, "po dialog");
    const supplier = open.querySelector<HTMLInputElement>('[role="combobox"]');
    if (!supplier) throw new Error("no supplier lookup");
    expect(unmarkedFields(document.body)).toEqual([]);
    await focus(supplier);
    await type(supplier, "harbor");
    await until(() => open.querySelector('[role="option"]'), "supplier option", 3000);
    await press(supplier, "Enter");
    expect(supplier.value).toBe("Harbor Valve Co");
    const item = open.querySelectorAll<HTMLInputElement>('[role="combobox"]')[1];
    if (!item) throw new Error("no item lookup");
    await focus(item);
    await type(item, "valve");
    await until(() => open.querySelector('[role="option"]'), "item option", 3000);
    await press(item, "Enter");
    const rate = await until(() => [...open.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === "212.75"), "rate filled from the item");
    const qty = [...open.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === "1");
    if (!qty) throw new Error("no qty");
    await type(qty, "4");
    expect(rate.value).toBe("212.75");
    await until(() => byText(".erp-form-total", /\$851\.00/), "total");
    await click(byText("button", "Save as draft") as Element);
    await until(() => window.location.pathname === "/erp/purchase-orders/PUR-ORD-2026-00006", "new po");
    await until(() => document.activeElement?.id === "erp-panel-title", "focus on the new order", 3000);
    await until(() => byText(".erp-panel__actions button", "Submit"), "submit button");

    await click(byText(".erp-panel__actions button", "Submit") as Element);
    const confirm = await until(dialog, "confirm");
    expect(confirm.textContent).toContain("Submit purchase order PUR-ORD-2026-00006?");
    await until(() => document.activeElement === byText("button", "Keep draft", confirm), "safe choice focused");
    await click(byText("button", "Submit purchase order", confirm) as Element);
    await until(() => byText(".erp-panel__actions button", "Create bill"), "create bill");

    await click(byText(".erp-panel__actions button", "Create bill") as Element);
    const billForm = await until(dialog, "bill dialog");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect((billForm.querySelector('[role="combobox"]') as HTMLInputElement).value).toContain("PUR-ORD-2026-00006");
    await click(byText("button", "Save as draft", billForm) as Element);
    await until(() => window.location.pathname === "/erp/bills/ACC-PINV-2026-00005", "new bill");
    await until(() => byText(".erp-panel__actions button", "Submit"), "bill submit");
    await click(byText(".erp-panel__actions button", "Submit") as Element);
    await click(byText("button", "Submit bill", (await until(dialog, "bill confirm")) as HTMLElement) as Element);
    await until(() => byText(".erp-panel__actions button", "Pay"), "pay button");

    await click(byText(".erp-panel__actions button", "Pay") as Element);
    const pay = await until(dialog, "pay dialog");
    expect(unmarkedFields(document.body)).toEqual([]);
    const amount = [...pay.querySelectorAll<HTMLInputElement>("input")].find((input) => input.inputMode === "decimal");
    expect(amount?.value).toBe("851.00");
    await click(byText("button", "Pay", pay) as Element);
    await until(() => byText(".ui-status", "Paid"), "paid status");
    expect(fake.calls.some((call) => call.method === "POST" && call.path === "/api/v1/erp/bills/ACC-PINV-2026-00005/payments")).toBe(true);
  });

  it("approves from the queue after a confirm", async () => {
    await render("/erp/approvals");
    const approve = await until(() => byText("button", /^Approve PUR-ORD-2026-00004/), "approve button");
    await click(approve);
    const confirm = await until(dialog, "confirm");
    await press(confirm, "Escape");
    await act(async () => confirm.dispatchEvent(new Event("cancel", { cancelable: true })));
    await until(() => !dialog(), "closed by Escape");
    await click(approve);
    await click(byText("button", "Approve", (await until(dialog, "confirm again")) as HTMLElement) as Element);
    await until(() => !byText("button", /^Approve PUR-ORD-2026-00004/), "row gone");
    expect(document.querySelectorAll(".erp-approval")).toHaveLength(1);
  });

  it("links a docs page and unlinks it", async () => {
    await render("/erp/bills/ACC-PINV-2026-00001");
    const link = await until(() => byText(".erp-section button", "Link"), "link button");
    await click(link);
    const open = await until(dialog, "link dialog");
    const page = open.querySelector<HTMLInputElement>('[role="combobox"]');
    if (!page) throw new Error("no page lookup");
    await until(() => document.activeElement === open.querySelector('[name="kind"]'), "focus on the first choice");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(open.querySelector("legend")?.textContent).toBe("Link aRequired");
    expect(labelText(page)).toBe("PageRequired");
    expect(labelText(open.querySelector('[name="title"]'))).toBe("TitleOptional");
    await focus(page);
    await type(page, "calder");
    await until(() => open.querySelector('[role="option"]'), "page option", 3000);
    await press(page, "Enter");
    await click(byText("button", "Link", open) as Element);
    await until(() => byText(".erp-link__title", "Calder supply agreement"), "new link");
    await click(document.querySelector('[aria-label="Unlink Calder supply agreement"]') as Element);
    await until(() => !byText(".erp-link__title", "Calder supply agreement"), "unlinked");
  });

  it("checks a pasted link on the page, and keeps it with the server's reason on the field when the link fails", async () => {
    let refused = false;
    useTransport(
      transport(fake, ERP_ON, (method, path) => {
        if (method !== "POST" || !path.endsWith("/links") || refused) return null;
        refused = true;
        return { status: 422, body: { error: { code: "erp_invalid", message: "target: a task id", fields: { target: "a task id" } } } };
      }),
    );
    await render("/erp/bills/ACC-PINV-2026-00001");
    await click(await until(() => byText(".erp-section button", "Link"), "link button"));
    const open = await until(dialog, "link dialog");
    await click(open.querySelector('input[type="radio"][name="kind"]:not(:checked)') as Element);
    const address = await until(() => open.querySelector<HTMLInputElement>('[name="address"]'), "address field");
    const title = open.querySelector<HTMLInputElement>('[name="title"]') as HTMLInputElement;
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(labelText(address)).toBe("Task addressRequired");
    expect(labelText(title)).toBe("TitleRequired");
    await type(address, "/docs/pages/1");
    await click(byText("button", "Link", open) as Element);
    await until(() => address.getAttribute("aria-invalid") === "true", "client check");
    expect(fieldError(address)).toBe("Paste the address of a task, such as /tasks/…");
    expect(fieldError(title)).toBe("Title is required.");
    expect(fake.calls.some((call) => call.method === "POST")).toBe(false);

    await type(address, "/tasks/t-42");
    await type(title, "Chase the invoice");
    await click(byText("button", "Link", open) as Element);
    await until(() => fieldError(address) === "A task id.", "server error on the address");
    expect(address.value).toBe("/tasks/t-42");
    expect(title.value).toBe("Chase the invoice");
    await click(byText("button", "Link", open) as Element);
    await until(() => byText(".erp-link__title", "Chase the invoice"), "new link");
  });
});

describe("deleting", () => {
  it("deletes a draft after a plain confirm and goes back to the list", async () => {
    await render("/erp/purchase-orders/PUR-ORD-2026-00004");
    await until(() => byText("button", "Delete"), "delete button");
    await click(byText("button", "Delete") as Element);
    const open = await until(dialog, "delete dialog");
    expect(open.getAttribute("role")).toBe("alertdialog");
    expect(open.querySelector("input")).toBeNull();
    await click(byText("button", "Delete purchase order", open) as Element);
    await until(() => window.location.pathname === "/erp/purchase-orders", "back on the list");
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.endsWith("/purchase-orders/PUR-ORD-2026-00004"))).toBe(true);
    await until(() => !rows().some((row) => row.dataset.rowKey === "PUR-ORD-2026-00004"), "row gone");
  });

  it("offers no Delete on a submitted document", async () => {
    await render("/erp/bills/ACC-PINV-2026-00003");
    await until(() => byText("button", "Cancel bill"), "cancel button");
    expect(byText("button", "Delete")).toBeNull();
  });

  it("asks for the id typed, and offers Disable when documents use the record", async () => {
    await render("/erp/suppliers/Mesa%20Logistics");
    await until(() => byText("button", "Delete"), "delete button");
    await click(byText("button", "Delete") as Element);
    const open = await until(dialog, "delete dialog");
    const submit = byText("button", "Delete supplier", open) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const typed = open.querySelector<HTMLInputElement>("input");
    if (!typed) throw new Error("no confirm field");
    await type(typed, "Mesa Logistics");
    await until(() => !submit.disabled, "submit enabled");
    await click(submit);
    const offer = await until(() => byText("dialog[open] h2, dialog[open] [id]", /is in use/), "disable offer");
    expect(offer.textContent).toContain("Mesa Logistics is in use");
    expect(dialog()?.textContent).toContain("disable it instead");
    await click(byText("button", "Disable supplier") as Element);
    await until(() => fake.calls.some((call) => call.method === "PATCH" && (call.body as { disabled?: boolean })?.disabled === true), "disabled");
    await until(() => byText("button", "Enable"), "enable offered");
  });

  it("deletes a customer nothing uses from the new Customers tab", async () => {
    fake.handle("POST", "/api/v1/erp/customers", new URLSearchParams(), { name: "Lone Customer" });
    await render("/erp/customers/Lone%20Customer");
    await until(() => byText("button", "Delete"), "delete button");
    await click(byText("button", "Delete") as Element);
    const open = await until(dialog, "delete dialog");
    await type(open.querySelector("input") as HTMLInputElement, "Lone Customer");
    await click(byText("button", "Delete customer", open) as Element);
    await until(() => window.location.pathname === "/erp/customers", "back on the list");
    expect(fake.handle("GET", "/api/v1/erp/customers/Lone%20Customer", new URLSearchParams(), undefined).status).toBe(404);
  });

  it("shows no Delete or Disable to readers", async () => {
    fake = createFakeErp({ info: { can: { purchase: false, accounts: false, approve: false, admin: false } } });
    useTransport(transport(fake, ERP_ON));
    await render("/erp/suppliers/Mesa%20Logistics");
    await until(() => document.querySelector(".erp-section"), "details");
    expect(byText("button", "Delete")).toBeNull();
    expect(byText("button", "Disable")).toBeNull();
  });
});

describe("bill and payment forms", () => {
  it("asks for the order, or the supplier and lines, by what the bill is for, and the marks follow", async () => {
    await render("/erp/bills");
    await until(() => rows().length > 0, "rows");
    await click(byText("button", "New bill") as Element);
    const open = await until(dialog, "bill dialog");
    await until(() => document.activeElement === open.querySelector('[name="source"]'), "focus on the choice");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(open.querySelector("legend")?.textContent).toBe("What is it for?Required");
    const order = open.querySelector<HTMLInputElement>('[name="from_po"]') as HTMLInputElement;
    expect(labelText(order)).toBe("Purchase orderRequired");
    expect(order.getAttribute("aria-required")).toBe("true");
    expect(open.querySelector(".erp-form-lines")).toBeNull();

    await click(byText("button", "Save as draft", open) as Element);
    await until(() => order.getAttribute("aria-invalid") === "true", "order needed");
    expect(fieldError(order)).toBe("Purchase order is required.");

    await click(open.querySelectorAll('input[name="source"]')[1] as Element);
    expect(unmarkedFields(document.body)).toEqual([]);
    const supplier = open.querySelector<HTMLInputElement>('[name="supplier"]') as HTMLInputElement;
    expect(labelText(supplier)).toBe("SupplierRequired");
    expect(open.querySelector(".erp-form-lines > legend")?.textContent).toBe("LinesRequired");
    expect(open.textContent).not.toContain("Purchase order is required.");
    await click(byText("button", "Save as draft", open) as Element);
    await until(() => supplier.getAttribute("aria-invalid") === "true", "supplier needed");
    expect(fieldError(supplier)).toBe("Supplier is required.");
    expect(open.textContent).toContain("Add at least one item.");
    expect(fake.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("asks which bill or invoice a payment is for when none was chosen", async () => {
    await render("/erp/payments");
    await click(await until(() => byText("button", "Record payment"), "record payment"));
    const open = await until(dialog, "payment dialog");
    await until(() => document.activeElement === open.querySelector('[name="kind"]'), "focus on the choice");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(open.querySelector("legend")?.textContent).toBe("PaymentRequired");
    const bill = open.querySelector<HTMLInputElement>('[name="document"]') as HTMLInputElement;
    expect(labelText(bill)).toBe("BillRequired");
    expect(labelText(open.querySelector('[name="reference"]'))).toBe("ReferenceOptional");
    await click(byText("button", "Pay", open) as Element);
    await until(() => bill.getAttribute("aria-invalid") === "true", "bill needed");
    expect(fieldError(bill)).toBe("Bill is required.");
    expect(fake.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("marks every field of a new invoice", async () => {
    await render("/erp/invoices");
    await until(() => rows().length > 0, "rows");
    await click(byText("button", "New invoice") as Element);
    const open = await until(dialog, "invoice dialog");
    await until(() => document.activeElement === open.querySelector('[name="customer"]'), "focus on the customer");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(labelText(open.querySelector('[name="customer"]'))).toBe("CustomerRequired");
    expect(labelText(open.querySelector('[name="customer_ref"]'))).toBe("Customer's referenceOptional");
  });
});

const lineCells = (open: Element, row: number) => {
  const group = open.querySelector(`[role="group"][aria-label="Line ${row}"]`);
  if (!group) throw new Error(`no line ${row}`);
  const [qty, rate] = [...group.querySelectorAll<HTMLInputElement>("input:not([role=combobox])")];
  return { item: group.querySelector<HTMLInputElement>('[role="combobox"]') as HTMLInputElement, qty: qty as HTMLInputElement, rate: rate as HTMLInputElement };
};

async function pickFirst(lookup: HTMLInputElement, text: string) {
  await focus(lookup);
  await type(lookup, text);
  await until(() => document.querySelector(`#${CSS.escape(lookup.getAttribute("aria-controls") ?? "")} [role="option"]`), `options for ${text}`, 3000);
  await press(lookup, "Enter");
}

async function openNew(): Promise<HTMLDialogElement> {
  await render("/erp/purchase-orders");
  await until(() => rows().length === 5, "rows");
  await click(byText("button", "New purchase order") as Element);
  return until(dialog, "po dialog");
}

describe("purchase order form", () => {
  it("keeps the header and every line when the save fails, shows error.fields on their cells, and comes back after a close", async () => {
    let attempts = 0;
    useTransport(
      transport(fake, ERP_ON, (method, path) => {
        if (method !== "POST" || path !== "/api/v1/erp/purchase-orders") return null;
        attempts += 1;
        if (attempts > 1) return null;
        return {
          status: 422,
          body: { error: { code: "erp_invalid", message: "lines.0.qty must be more than zero", fields: { "lines.0.qty": "must be more than zero", required_by: "must be a date such as 2026-12-16" } } },
        };
      }),
    );
    const open = await openNew();
    const supplier = open.querySelector<HTMLInputElement>('[role="combobox"]') as HTMLInputElement;
    await pickFirst(supplier, "harbor");
    await click(byText("button", "Add line", open) as Element);
    const second = lineCells(open, 2);
    await pickFirst(second.item, "valve");
    await until(() => lineCells(open, 2).rate.value === "212.75", "rate from the item");
    await type(lineCells(open, 2).qty, "4");
    const item = lineCells(open, 2).item.value;
    await click(byText("button", "Save as draft", open) as Element);

    const qty = await until(() => (lineCells(open, 2).qty.getAttribute("aria-invalid") === "true" ? lineCells(open, 2).qty : null), "error on the second line's qty");
    expect(fieldError(qty)).toBe("Must be more than zero.");
    expect(lineCells(open, 1).qty.getAttribute("aria-invalid")).toBeNull();
    const requiredBy = open.querySelector<HTMLInputElement>('[name="required_by"]') as HTMLInputElement;
    expect(fieldError(requiredBy)).toBe("Must be a date such as 2026-12-16.");
    expect(supplier.value).toBe("Harbor Valve Co");
    expect(lineCells(open, 2).item.value).toBe(item);
    expect(qty.value).toBe("4");
    expect(lineCells(open, 2).rate.value).toBe("212.75");
    expect(dialog()).toBe(open);
    expect(storedDrafts()).toContain("Harbor Valve Co");

    await click(open.querySelector('[aria-label="Close"]') as Element);
    await until(() => !dialog(), "closed");
    await click(byText("button", "New purchase order") as Element);
    const again = await until(dialog, "reopened");
    expect(again.textContent).toContain("Your unsaved entries are back.");
    expect((again.querySelector('[role="combobox"]') as HTMLInputElement).value).toBe("Harbor Valve Co");
    expect(lineCells(again, 2).qty.value).toBe("4");
    expect(lineCells(again, 2).item.value).toBe(item);

    await click(byText("button", "Save as draft", again) as Element);
    await until(() => window.location.pathname === "/erp/purchase-orders/PUR-ORD-2026-00006", "saved");
    const sent = fake.calls.filter((call) => call.method === "POST" && call.path === "/api/v1/erp/purchase-orders");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({ supplier: "Harbor Valve Co", lines: [{ qty: 4, rate: "212.75" }] });
    expect(storedDrafts()).toBe("");
  });

  it("checks the header and each line on the page before it sends anything", async () => {
    const open = await openNew();
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(open.querySelector(".erp-form-lines > legend")?.textContent).toBe("LinesRequired");
    expect(labelText(lineCells(open, 1).item)).toBe("ItemRequired");
    expect(labelText(lineCells(open, 1).qty)).toBe("QtyRequired");
    expect(labelText(lineCells(open, 1).rate)).toBe("Rate (USD)Optional");
    expect(lineCells(open, 1).item.getAttribute("aria-required")).toBe("true");
    await type(lineCells(open, 1).qty, "0");
    await type(lineCells(open, 1).rate, "12,34,5");
    await click(byText("button", "Save as draft", open) as Element);
    const supplier = open.querySelector<HTMLInputElement>('[role="combobox"]') as HTMLInputElement;
    await until(() => supplier.getAttribute("aria-invalid") === "true", "client check");
    expect(fieldError(supplier)).toBe("Supplier is required.");
    expect(fieldError(lineCells(open, 1).item)).toBe("Choose an item.");
    expect(fieldError(lineCells(open, 1).qty)).toBe("Enter a quantity more than zero.");
    expect(fieldError(lineCells(open, 1).rate)).toBe("Enter a price such as 1890.00.");
    expect(document.activeElement).toBe(supplier);
    expect(open.textContent).toContain("4 fields need a change");
    expect(fake.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("adds a new supplier from the lookup and picks it", async () => {
    const open = await openNew();
    const supplier = open.querySelector<HTMLInputElement>('[role="combobox"]') as HTMLInputElement;
    await focus(supplier);
    await type(supplier, "Quarry Steel");
    const entry = await until(() => byText('[role="option"]', "Add new supplier…", open), "add new entry", 3000);
    expect(entry.getAttribute("aria-selected")).toBe("true");
    await press(supplier, "Enter");
    const create = await until(() => (document.querySelectorAll("dialog[open]").length === 2 ? [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")][1] : null), "create dialog");
    expect(create.textContent).toContain("New supplier");
    await act(async () => create.dispatchEvent(new Event("cancel", { cancelable: true })));
    await until(() => document.querySelectorAll("dialog[open]").length === 1, "escape closes only the create dialog");
    expect(dialog()).toBe(open);
    await focus(supplier);
    await type(supplier, "Quarry Steel");
    await press((await until(() => (byText('[role="option"]', "Add new supplier…", open) ? supplier : null), "add new again", 3000)) as Element, "Enter");
    const again = await until(() => (document.querySelectorAll("dialog[open]").length === 2 ? [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")][1] : null), "create dialog again");
    const name = again.querySelector<HTMLInputElement>('[name="name"]') as HTMLInputElement;
    expect(name.value).toBe("Quarry Steel");
    await until(() => document.activeElement === name, "focus on the name");
    expect(unmarkedFields(document.body)).toEqual([]);
    await click(byText("button", "Add supplier", again) as Element);
    await until(() => document.querySelectorAll("dialog[open]").length === 1, "create dialog closed");
    expect(supplier.value).toBe("Quarry Steel");
    expect(fake.calls.find((call) => call.method === "POST" && call.path === "/api/v1/erp/suppliers")?.body).toMatchObject({ name: "Quarry Steel" });
    expect(dialog()).toBe(open);
  });

  it("adds a new item from a line by click, picks it and takes its price", async () => {
    const open = await openNew();
    const item = lineCells(open, 1).item;
    await focus(item);
    await type(item, "Gasket");
    const entry = await until(() => byText('[role="option"]', "Add new item…", open), "add new item", 3000);
    await click(entry);
    const create = await until(() => (document.querySelectorAll("dialog[open]").length === 2 ? [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")][1] : null), "create dialog");
    expect((create.querySelector('[name="code"]') as HTMLInputElement).value).toBe("GASKET");
    await until(() => document.activeElement === create.querySelector('[name="code"]'), "focus on the new item's code");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect((create.querySelector('[name="name"]') as HTMLInputElement).value).toBe("Gasket");
    await type(create.querySelector('[name="rate"]') as HTMLInputElement, "3.50");
    await click(byText("button", "Add item", create) as Element);
    await until(() => document.querySelectorAll("dialog[open]").length === 1, "create dialog closed");
    expect(lineCells(open, 1).item.value).toBe("Gasket");
    await until(() => lineCells(open, 1).rate.value === "3.50", "price of the new item");
  });

  it("offers Add new only to people who may create suppliers", async () => {
    act(() => root?.unmount());
    document.body.innerHTML = "";
    await render("/erp/purchase-orders", { ...MEMBER, permissions: ["erp:read"] });
    await until(() => rows().length === 5, "rows");
    await click(byText("button", "New purchase order") as Element);
    const open = await until(dialog, "po dialog");
    const supplier = open.querySelector<HTMLInputElement>('[role="combobox"]') as HTMLInputElement;
    await focus(supplier);
    await type(supplier, "Quarry Steel");
    await until(() => byText(".erp-lookup__none", "No matches", open), "no matches", 3000);
    expect(byText('[role="option"]', "Add new supplier…", open)).toBeNull();
  });
});

describe("reports", () => {
  it("runs the first report with money in the locale and a total row", async () => {
    await render("/erp/reports");
    await until(() => byText("#erp-report-title", "Accounts Payable"), "report title");
    await until(() => byText("tfoot td", "Total"), "totals");
    expect(document.querySelector("tfoot")?.textContent).toContain("$");
    await click(byText(".erp-report-pick", /Trial Balance/) as Element);
    await until(() => byText("#erp-report-title", "Trial Balance"), "second report");
    await until(() => byText("td", "Creditors"), "trial balance rows");
  });
});

describe("rules", () => {
  const base: ErpInfo = createFakeErp().info;
  it("offers only what the role and state allow", () => {
    const fakeErp = createFakeErp();
    const get = (path: string) => fakeErp.handle("GET", path, new URLSearchParams(), undefined).body as never;
    const draft = get("/api/v1/erp/purchase-orders/PUR-ORD-2026-00004");
    expect(actionsFor("purchase_order", draft, base)).toEqual({ actions: ["approve", "reject"], forms: ["edit", "delete"] });
    const bill = get("/api/v1/erp/bills/ACC-PINV-2026-00003");
    expect(actionsFor("bill", bill, base)).toEqual({ actions: ["cancel"], forms: ["pay"] });
    const reader = { ...base, can: { purchase: false, accounts: false, approve: false, admin: false } };
    expect(actionsFor("bill", bill, reader)).toEqual({ actions: [], forms: [] });
    expect(actionsFor("supplier", get("/api/v1/erp/suppliers/Mesa%20Logistics"), reader)).toEqual({ actions: [], forms: [] });
    expect(actionsFor("supplier", get("/api/v1/erp/suppliers/Mesa%20Logistics"), base)).toEqual({ actions: ["disable"], forms: ["edit", "delete"] });
    const cancelled = { ...(bill as object), state: "cancelled" } as never;
    expect(actionsFor("bill", cancelled, base).forms).not.toContain("delete");
  });

  it("reads pasted task and chat addresses", () => {
    expect(targetFromAddress("task", "https://zero.example.com/tasks/t-42/")).toBe("t-42");
    expect(targetFromAddress("chat", "/chat/stream/procurement/topic/Calder%20bill")).toBe("stream/procurement/topic/Calder bill");
    expect(targetFromAddress("task", "/docs/pages/1")).toBeNull();
    expect(targetFromAddress("chat", "  ")).toBeNull();
  });

  it("words approval actions in the past tense", () => {
    expect(pastTense("Approve")).toBe("approved");
    expect(pastTense("Reject")).toBe("rejected");
    expect(pastTense("Send back")).toBe("done: Send back");
  });
});
