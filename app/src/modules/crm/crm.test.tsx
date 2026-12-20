// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { type Transport, webTransport } from "../../api/transport";
import { forgetGates, keptGates } from "../../shell/gate";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { formatDateTime } from "../erp/format";
import CrmPage, { readyTiming } from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
readyTiming.retryMs = 40;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const answer = (status: number, data?: unknown) =>
  status === 204 ? { status, contentType: "", body: new Uint8Array() } : { status, contentType: "application/json", body: encode(data) };

const ADMIN = { id: "p-1", email: "ada@example.com", name: "Ada Example", roles: ["admin"], permissions: [] as string[], photo_url: null };
const MEMBER = { id: "p-2", email: "bo@example.com", name: "Bo Example", roles: [], permissions: ["crm:read", "crm:write"], photo_url: null };
const READER = { id: "p-3", email: "cy@example.com", name: "Cy Example", roles: [], permissions: ["crm:read"], photo_url: null };
/** A person from People who owns records here. */
const OWNER = { id: "p-9", name: "Lin Owner", email: "lin@example.com", title: null, active: true };
/** The directory People answers from: the owner and the signed-in admin. */
const DIRECTORY = [OWNER, { id: ADMIN.id, name: ADMIN.name, email: ADMIN.email, title: null, active: true }];
const T = "2026-12-01T10:00:00Z";
const stamp = { created_at: T, updated_at: T };

type Row = Record<string, unknown> & { id: string };
interface Store {
  state: string;
  companies: Row[];
  people: Row[];
  deals: Row[];
  notes: Row[];
  /** Records answer 503 crm_unavailable, as when the engine throttles or restarts while its state reads ready. */
  unavailable?: boolean;
  /** Record lists never answer, so the page stays loading. */
  hold?: boolean;
  /** What a failed install adds to the status. */
  failed?: { error: string; attempts: number; retry_at: string };
  /** The next remove or purge answers this error. */
  adminError?: { status: number; code: string; message: string };
  /** The status answers 403, as for a person without crm:read. */
  forbidden?: boolean;
  /** The status never answers. */
  holdStatus?: boolean;
  /** Every page of deals has one more after it, as in a very large CRM. */
  endless?: boolean;
  /** A create or update that names an owner answers 400 invalid_field on owner_id. */
  refuseOwner?: boolean;
}
const seeded = (): Store => ({
  state: "ready",
  companies: [{ id: "c1", name: "Example Corp", domain: "example.com", owner_id: OWNER.id, ...stamp }],
  people: [{ id: "pe1", first_name: "Ada", last_name: "Example", email: "ada@example.com", phone: null, job_title: "Buyer", company_id: "c1", ...stamp }],
  deals: [
    { id: "d1", name: "Example renewal", stage: "screening", amount: 1200.5, currency: "USD", close_date: null, company_id: "c1", person_id: null, owner_id: OWNER.id, ...stamp },
    { id: "d2", name: "Example pilot", stage: "new", amount: null, currency: null, close_date: null, company_id: null, person_id: null, owner_id: null, ...stamp },
  ],
  notes: [{ id: "n1", title: "", body: "First call went well.", company_id: "c1", person_id: null, deal_id: null, ...stamp }],
});

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: Record<string, unknown>;
}
let calls: Call[] = [];
let store: Store = seeded();
let root: Root | null = null;
let next = 0;

function install(): void {
  calls = [];
  const transport: Transport = {
    ...webTransport,
    request: async (method, path, _headers, body) => {
      const url = new URL(path, "http://app.test");
      const parsed = body && body.byteLength ? (JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>) : undefined;
      calls.push({ method, path: url.pathname, query: url.searchParams, body: parsed });
      if (url.pathname.startsWith("/api/v1/people/")) {
        const person = DIRECTORY.find((p) => p.id === decodeURIComponent(url.pathname.slice("/api/v1/people/".length)));
        return person ? answer(200, person) : answer(404, { error: { code: "not_found", message: "Not found" } });
      }
      if (url.pathname === "/api/v1/people") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return answer(200, { items: DIRECTORY.filter((p) => p.name.toLowerCase().includes(q)), next_cursor: null });
      }
      const parts = url.pathname.replace("/api/v1/crm/", "").split("/");
      if (store.forbidden) return answer(403, { error: { code: "forbidden", message: "needs crm:read" } });
      if (parts[0] === "status") return store.holdStatus ? new Promise<never>(() => {}) : answer(200, { state: store.state, ...store.failed });
      if (parts[0] === "admin" && (parts[1] === "remove" || parts[1] === "purge")) {
        if (store.adminError) return answer(store.adminError.status, { error: { code: store.adminError.code, message: store.adminError.message, hint: "agent hint" } });
        store.state = "off";
        return answer(200, { state: "off" });
      }
      if (parts[0] === "admin" && parts[1] === "install") {
        store.failed = undefined;
        store.state = "installing";
        return answer(202, { state: "installing" });
      }
      if (store.hold && method === "GET") return new Promise<never>(() => {});
      if (store.unavailable) {
        return answer(503, { error: { code: "crm_unavailable", message: "the CRM engine is not installed or does not answer", hint: "An admin installs it from CRM, or with `omzero crm admin install`; `omzero crm status` shows its state." } });
      }
      const kind = parts[0] as "companies" | "people" | "deals" | "notes";
      const rows = store[kind];
      if (!Array.isArray(rows)) return answer(404, { error: { code: "not_found", message: "Not found" } });
      const id = parts[1];
      if (!id && method === "GET" && kind === "deals" && store.endless) return answer(200, { items: rows.slice(0, 1), next_cursor: "more" });
      if (!id && method === "GET") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const items = rows.filter((r) => {
          for (const key of ["company_id", "person_id", "deal_id", "stage", "owner_id"]) {
            const want = url.searchParams.get(key);
            if (want !== null && r[key] !== want) return false;
          }
          return !q || JSON.stringify(r).toLowerCase().includes(q);
        });
        const from = Number(url.searchParams.get("cursor") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "50");
        const cut = items.slice(from, from + limit);
        return answer(200, { items: cut, next_cursor: from + limit < items.length ? String(from + limit) : null });
      }
      if (store.refuseOwner && typeof parsed?.owner_id === "string") {
        return answer(400, { error: { code: "invalid_field", message: "owner_id is not a person in People", fields: { owner_id: "Pick a person from People." } } });
      }
      if (!id && method === "POST" && typeof parsed?.currency === "string" && !/^[A-Z]{3}$/.test(parsed.currency)) {
        return answer(400, { error: { code: "invalid_currency", message: "currency must be a 3 letter ISO 4217 code", fields: { currency: "Use a 3 letter code." } } });
      }
      // The engine keeps company domains unique: the server answers 409 conflict without naming a field.
      const taken = (r: Row) => kind === "companies" && typeof parsed?.domain === "string" && r.domain === parsed.domain && r.id !== id;
      if ((method === "POST" || method === "PATCH") && rows.some(taken)) {
        return answer(409, { error: { code: "conflict", message: "the CRM engine refused it: Another record has this domain." } });
      }
      if (!id && method === "POST") {
        const row = { id: `new${next++}`, ...parsed, ...stamp } as Row;
        rows.push(row);
        return answer(201, row);
      }
      const at = rows.findIndex((r) => r.id === id);
      if (at < 0) return answer(404, { error: { code: "not_found", message: "Not found" } });
      if (method === "PATCH") {
        rows[at] = { ...rows[at], ...parsed } as Row;
        return answer(200, rows[at]);
      }
      if (method === "DELETE") {
        rows.splice(at, 1);
        return answer(204);
      }
      return answer(200, rows[at]);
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

async function render(me = ADMIN, at = "/crm"): Promise<void> {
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
            <CrmPage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  forgetGates();
  document.body.innerHTML = "";
  store = seeded();
});

const text = () => document.body.textContent ?? "";
/** Each field label of a dialog with its Required or Optional mark. */
const marks = (dialog: Element) =>
  Object.fromEntries([...dialog.querySelectorAll(".ui-field__label")].map((label) => [label.firstChild?.textContent, label.querySelector(".ui-field__mark")?.textContent]));
const crmKept = () => keptGates().filter(([key]) => key.includes("\ncrm\n"));
const asked = () => calls.filter((c) => c.path === "/api/v1/crm/status").length;
const button = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label) ?? null;
const openDialog = () => [...document.querySelectorAll("dialog")].find((d) => d.open) ?? null;
const click = (el: HTMLElement) => act(async () => el.click());
async function openAdd(label: string): Promise<HTMLDialogElement> {
  await click((await until(() => button(label), label)) as HTMLButtonElement);
  return until(openDialog, `${label} dialog`);
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const field = (label: string, scope: ParentNode = document) => scope.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
async function tab(label: string) {
  const t = await until(() => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((x) => x.textContent === label), `${label} tab`);
  await click(t);
}

const adminTab = () => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((x) => x.textContent === "Admin");
const posts = (name: string) => calls.filter((c) => c.method === "POST" && c.path === `/api/v1/crm/admin/${name}`);

describe("crm page: admin", () => {
  it("hides the Admin tab and the header description without crm:admin", async () => {
    await render(MEMBER);
    await until(() => document.querySelector(".crm-board"), "board");
    expect(adminTab()).toBeUndefined();
    expect(document.querySelector(".ui-page-header__description")).toBeNull();
    expect(text()).not.toContain("Companies, people and deals.");
  });

  it("removes after a plain confirmation and then shows the not-installed page", async () => {
    await render();
    await tab("Admin");
    expect(text()).toContain("Ready");
    await click(await until(() => button("Remove CRM"), "remove button"));
    const dialog = await until(openDialog, "remove dialog");
    expect(dialog.textContent).toContain("stay on the server");
    expect(dialog.textContent).toContain("installing CRM again brings them back");
    expect(posts("remove")).toHaveLength(0);
    await click(await until(() => button("Remove", dialog), "confirm"));
    await until(() => text().includes("CRM is not installed yet"), "not installed page");
    expect(posts("remove")).toHaveLength(1);
    expect(posts("remove")[0]?.body).toBeUndefined();
  });

  it("purges with the word crm, and a wrong word shows on the field", async () => {
    await render();
    await tab("Admin");
    await click(await until(() => button("Delete CRM data…"), "purge button"));
    const dialog = await until(openDialog, "purge dialog");
    store.adminError = { status: 400, code: "crm_confirm", message: "confirm is not crm" };
    await type(await until(() => dialog.querySelector<HTMLInputElement>("input[name=confirm]"), "word field"), "nope");
    await click(await until(() => button("Delete everything", dialog), "delete"));
    await until(() => dialog.textContent?.includes("Type crm to confirm."), "field error");
    expect(posts("purge")[0]?.body).toEqual({ confirm: "nope" });
    store.adminError = undefined;
    await type(dialog.querySelector<HTMLInputElement>("input[name=confirm]") as HTMLInputElement, "crm");
    await click(await until(() => button("Delete everything", dialog), "delete again"));
    await until(() => text().includes("CRM is not installed yet"), "not installed page");
    expect(posts("purge")[1]?.body).toEqual({ confirm: "crm" });
  });

  it("explains a busy answer and offers Try again after a failed purge", async () => {
    await render();
    await tab("Admin");
    await click(await until(() => button("Delete CRM data…"), "purge button"));
    const dialog = await until(openDialog, "purge dialog");
    store.adminError = { status: 409, code: "crm_busy", message: "busy" };
    await type(await until(() => dialog.querySelector<HTMLInputElement>("input[name=confirm]"), "word field"), "crm");
    await click(await until(() => button("Delete everything", dialog), "delete"));
    await until(() => dialog.textContent?.includes("Another change is running. Try again in a minute."), "busy text");
    expect(dialog.textContent).not.toContain("agent hint");
    store.adminError = { status: 409, code: "engine_database_foreign", message: "foreign" };
    await click(await until(() => button("Try again", dialog), "try again"));
    await until(() => dialog.textContent?.includes("belongs to something else"), "foreign text");
    store.adminError = { status: 503, code: "crm_unavailable", message: "down" };
    await click(await until(() => button("Try again", dialog), "try again 2"));
    await until(() => dialog.textContent?.includes("not answering right now. Try again in a moment. Nothing was changed."), "unavailable text");
  });
});

describe("crm page: failed install and access", () => {
  it("shows an admin why the install failed, when it retries, and posts the install again", async () => {
    store.state = "off";
    store.failed = { error: "image pull timed out", attempts: 2, retry_at: "2026-12-20T10:05:00Z" };
    await render();
    await until(() => text().includes("The last install failed: image pull timed out"), "failure");
    expect(text()).toContain("It tries again");
    await click(await until(() => button("Try again"), "try again"));
    await until(() => posts("install").length === 1, "install post");
  });

  it("tells a member only that it is not installed", async () => {
    store.state = "off";
    store.failed = { error: "image pull timed out", attempts: 2, retry_at: "2026-12-20T10:05:00Z" };
    await render(MEMBER);
    await until(() => text().includes("CRM is not installed yet"), "not installed");
    expect(text()).not.toContain("image pull");
    expect(button("Try again")).toBeNull();
  });

  it("after a revoked grant, a revisit shows no records and lands on the no-access page after one status", async () => {
    await render();
    await until(() => text().includes("Example pilot"), "records with access");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    store.forbidden = true;
    await render();
    expect(text()).not.toContain("Example pilot");
    await until(() => text().includes("You have no access to CRM yet"), "no access");
    expect(text()).not.toContain("Example pilot");
    expect(asked()).toBe(1);
  });

  it("keeps only a marker that the status said ready, never the answer, and drops it when CRM is off", async () => {
    await render();
    await until(() => text().includes("Example pilot"), "records");
    expect(crmKept().map(([, value]) => value)).toEqual(["content"]);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    store.state = "off";
    await render();
    await until(() => text().includes("CRM is not installed yet"), "not installed");
    expect(crmKept()).toEqual([]);
  });

  it("shows the no-access page on a 403", async () => {
    store.forbidden = true;
    await render(READER);
    await until(() => text().includes("You have no access to CRM yet"), "no access");
    expect(text()).toContain("Ask an admin to give you CRM access in Access.");
  });
});

describe("crm page: engine state", () => {
  it("offers an admin the install when the engine is off, and waits while it installs", async () => {
    store.state = "off";
    await render();
    const installButton = await until(() => button("Install CRM"), "install button");
    expect(text()).toContain("CRM is not installed yet");
    await click(installButton);
    await until(() => calls.find((c) => c.method === "POST" && c.path === "/api/v1/crm/admin/install"), "install call");
    await until(() => text().includes("CRM is being installed"), "installing state");
    store.state = "ready";
    await until(() => document.querySelector("[aria-label='Deals by stage']"), "board after install");
  });

  it("tells a member without admin rights to ask an admin", async () => {
    store.state = "off";
    await render(MEMBER);
    await until(() => text().includes("CRM is not installed yet"), "not installed");
    expect(text()).toContain("Ask an admin");
    expect(button("Install CRM")).toBeNull();
  });

  it("shows a person with crm:read only the records, with no add, edit, stage or note controls", async () => {
    await render(READER);
    const board = await until(() => document.querySelector<HTMLElement>(".crm-board"), "board");
    await until(() => board.textContent?.includes("Example renewal"), "deal");
    expect(button("Add deal")).toBeFalsy();
    expect(board.querySelector("select")).toBeNull();
    expect(board.textContent).toContain("Screening");
    const open = [...board.querySelectorAll<HTMLElement>(".crm-card__open")].find((b) => b.textContent?.includes("Example renewal"));
    if (!open) throw new Error("no card");
    await click(open);
    const panel = await until(openDialog, "panel");
    await until(() => panel.textContent?.includes("First call") || panel.querySelector(".crm-note-list") || panel.textContent?.includes("No notes yet"), "notes");
    expect(button("Save", panel)).toBeFalsy();
    expect(button("Delete", panel)).toBeFalsy();
    expect(button("Add note", panel)).toBeFalsy();
    expect(panel.querySelector("[aria-label='Delete note']")).toBeNull();
    expect(panel.querySelector<HTMLFieldSetElement>("fieldset")?.disabled).toBe(true);
    expect(panel.textContent).toContain("Ask an admin for CRM write access");
    await tab("Companies");
    await until(() => [...document.querySelectorAll("tr.ui-row--link")].some((r) => r.textContent?.includes("Example Corp")), "companies");
    expect(button("Add company")).toBeFalsy();
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
  });

  it("says in plain words when the records do not load, without the agents' hint", async () => {
    store.unavailable = true;
    await render();
    await until(() => text().includes("CRM is not answering right now. Try again in a moment."), "plain error");
    expect(text()).not.toContain("crm.admin_install");
  });

  it("says when the engine does not answer and asks again by itself", async () => {
    store.state = "unreachable";
    await render();
    await until(() => text().includes("CRM does not answer"), "unreachable");
    const before = asked();
    await until(() => asked() > before, "a second status read");
    store.state = "ready";
    await until(() => document.querySelector("[aria-label='Deals by stage']"), "board once it answers");
  });
});

describe("crm page: deals", () => {
  it("shows one column per stage with each deal's name, company and amount", async () => {
    await render();
    const board = await until(() => document.querySelector("[aria-label='Deals by stage']"), "board");
    expect([...board.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"))).toEqual(["New", "Screening", "Meeting", "Proposal", "Customer"]);
    const screening = await until(() => board.querySelector("[data-stage=screening]")?.textContent?.includes("Example Corp") && board.querySelector("[data-stage=screening]"), "company name");
    expect(screening.textContent).toContain("Example renewal");
    expect(screening.textContent).toContain(new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(1200.5));
    expect(board.querySelector("[data-stage=new]")?.textContent).toContain("Example pilot");
  });

  it("moves a deal with the stage picker on its card (PATCH stage)", async () => {
    await render();
    const picker = await until(() => document.querySelector<HTMLSelectElement>("select[aria-label='Stage of Example pilot']"), "stage picker");
    await choose(picker, "proposal");
    const patch = await until(() => calls.find((c) => c.method === "PATCH" && c.path === "/api/v1/crm/deals/d2"), "patch");
    expect(patch.body).toEqual({ stage: "proposal" });
    await until(() => document.querySelector("[data-stage=proposal]")?.textContent?.includes("Example pilot"), "card in proposal");
  });

  it("moves a deal and offers Undo, which sends the stage back", async () => {
    await render();
    const picker = await until(() => document.querySelector<HTMLSelectElement>("select[aria-label='Stage of Example pilot']"), "stage picker");
    await choose(picker, "proposal");
    await until(() => text().includes("Moved to Proposal"), "moved toast");
    await click((await until(() => button("Undo"), "undo button")) as HTMLElement);
    await until(() => calls.filter((c) => c.method === "PATCH").length === 2, "second patch");
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ stage: "proposal" }, { stage: "new" }]);
    await until(() => document.querySelector("[data-stage=new]")?.textContent?.includes("Example pilot"), "card back in new");
  });

  it("puts the tab in the path, so a tab click, a deep link and Back all work", async () => {
    await render();
    await until(() => document.querySelector("[aria-label='Deals by stage']"), "board");
    await tab("Companies");
    expect(window.location.pathname).toBe("/crm/companies");
    await until(() => text().includes("example.com"), "companies list");
    await tab("People");
    expect(window.location.pathname).toBe("/crm/people");
    await act(async () => {
      window.history.back();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(window.location.pathname).toBe("/crm/companies");
    expect(document.querySelector("[role=tabpanel]")?.getAttribute("aria-label")).toBe("Companies");
  });

  it("opens the tab a deep link names", async () => {
    await render(ADMIN, "/crm/people");
    await until(() => text().includes("Buyer"), "people list");
    expect(document.querySelector("[role=tabpanel]")?.getAttribute("aria-label")).toBe("People");
  });

  it("sends an unknown tab and the admin tab for a member to deals", async () => {
    await render(MEMBER, "/crm/admin");
    await until(() => window.location.pathname === "/crm/deals", "replace to deals");
    expect(document.querySelector("[role=tab][aria-selected=true]")?.textContent).toBe("Deals");
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    await render(ADMIN, "/crm/nonsense");
    await until(() => window.location.pathname === "/crm/deals", "replace to deals");
  });

  it("has a stage selector for one column at a time on a phone", async () => {
    await render();
    const pick = await until(() => document.querySelector<HTMLSelectElement>("select[aria-label='Stage to show']"), "stage selector");
    expect([...pick.options].map((o) => o.value)).toEqual(["new", "screening", "meeting", "proposal", "customer"]);
    expect(document.querySelector("[data-stage=new]")?.className).not.toContain("crm-column--other");
    await choose(pick, "screening");
    expect(document.querySelector("[data-stage=new]")?.className).toContain("crm-column--other");
    expect(document.querySelector("[data-stage=screening]")?.className).not.toContain("crm-column--other");
  });

  it("shows an empty board's next step and adds a deal", async () => {
    store.deals = [];
    await render();
    await until(() => text().includes("No deals yet"), "empty deals");
    expect(text()).toContain("Add one to start.");
    await click(button("Add deal") as HTMLButtonElement);
    const dialog = await until(openDialog, "add dialog");
    await type(field("Name", dialog) as HTMLInputElement, "Example expansion");
    await type(field("Amount", dialog) as HTMLInputElement, "300");
    await click(button("Add", dialog) as HTMLButtonElement);
    const post = await until(() => calls.find((c) => c.method === "POST" && c.path === "/api/v1/crm/deals"), "create");
    expect(post.body).toMatchObject({ name: "Example expansion", stage: "new", amount: 300, currency: "USD", company_id: null });
  });


  it("shows the server's refusal on the field it names", async () => {
    await render();
    await click((await until(() => button("Add deal"), "add button")) as HTMLButtonElement);
    const dialog = await until(openDialog, "add dialog");
    await type(field("Name", dialog) as HTMLInputElement, "Example deal");
    await type(field("Currency", dialog) as HTMLInputElement, "US");
    await click(button("Add", dialog) as HTMLButtonElement);
    const error = await until(() => dialog.querySelector("[role=alert]"), "field error");
    expect(error.closest(".ui-field")?.textContent).toContain("Currency");
    expect(openDialog()).toBe(dialog);
  });

  it("shows a domain another company has on the Domain field, in plain words, and keeps the dialog open", async () => {
    await render();
    await tab("Companies");
    await click((await until(() => button("Add company"), "add button")) as HTMLButtonElement);
    const dialog = await until(openDialog, "add dialog");
    await type(field("Name", dialog) as HTMLInputElement, "Example Twin");
    await type(field("Domain", dialog) as HTMLInputElement, "example.com");
    await click(button("Add", dialog) as HTMLButtonElement);
    const error = await until(() => dialog.querySelector("[role=alert]"), "field error");
    expect(error.closest(".ui-field")?.textContent).toContain("Domain");
    expect(error.textContent).toBe("Another company has this domain.");
    expect(document.body.textContent).not.toContain("the CRM engine refused");
    expect(openDialog()).toBe(dialog);
  });

  it("takes the amount as text with a decimal keypad and refuses one that is not a number before asking", async () => {
    await render();
    await click((await until(() => button("Add deal"), "add button")) as HTMLButtonElement);
    const dialog = await until(openDialog, "add dialog");
    const amount = field("Amount", dialog) as HTMLInputElement;
    expect([amount.type, amount.inputMode]).toEqual(["text", "decimal"]);
    await type(field("Name", dialog) as HTMLInputElement, "Example deal");
    await type(amount, "1,200");
    await click(button("Add", dialog) as HTMLButtonElement);
    const error = await until(() => dialog.querySelector("[role=alert]"), "amount error");
    expect(error.textContent).toBe("Enter the amount as a number, such as 1200.50.");
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/v1/crm/deals")).toBe(false);
  });

  it("shows grey rows while the board and the lists load, not a spinner", async () => {
    store.hold = true;
    await render();
    const loading = await until(() => document.querySelector("[role=status][aria-label='Loading deals']"), "loading deals");
    expect(loading.querySelectorAll(".ui-skeleton").length).toBe(5);
    expect(document.querySelector(".ui-spinner")).toBeNull();
    await tab("Companies");
    await until(() => document.querySelector("[role=status][aria-label='Loading companies']"), "loading companies");
  });
});

describe("crm page: companies and people", () => {
  it("lists companies, searches with q= and shows the empty state", async () => {
    await render();
    await tab("Companies");
    await until(() => text().includes("Example Corp") && text().includes("example.com"), "company row");
    const search = document.querySelector<HTMLInputElement>("input[type=search]") as HTMLInputElement;
    await type(search, "nothing here");
    await until(() => calls.find((c) => c.path === "/api/v1/crm/companies" && c.query.get("q") === "nothing here"), "search call");
    await until(() => text().includes("No companies match"), "no match");
  });

  it("marks every field of the three add forms Required or Optional, from the same rule that checks it", async () => {
    await render();
    let dialog = await openAdd("Add deal");
    expect(marks(dialog)).toEqual({ Name: "Required", Stage: "Optional", Amount: "Optional", Currency: "Optional", "Close date": "Optional", Company: "Optional", Contact: "Optional", Owner: "Optional" });
    await act(async () => dialog.close());
    await tab("Companies");
    dialog = await openAdd("Add company");
    expect(marks(dialog)).toEqual({ Name: "Required", Domain: "Optional", Owner: "Optional" });
    await act(async () => dialog.close());
    await tab("People");
    dialog = await openAdd("Add person");
    expect(marks(dialog)).toMatchObject({ "First name": "Required", "Last name": "Optional", Email: "Optional", Company: "Optional" });
  });

  it("says what to do on an empty company list and creates one", async () => {
    store.companies = [];
    await render();
    await tab("Companies");
    await until(() => text().includes("No companies yet"), "empty companies");
    expect(text()).toContain("Add one to start.");
    await click(button("Add company") as HTMLButtonElement);
    const dialog = await until(openDialog, "add dialog");
    await type(field("Name", dialog) as HTMLInputElement, "Example Labs");
    await type(field("Domain", dialog) as HTMLInputElement, "example.org");
    await click(button("Add", dialog) as HTMLButtonElement);
    const post = await until(() => calls.find((c) => c.method === "POST" && c.path === "/api/v1/crm/companies"), "create");
    expect(post.body).toEqual({ name: "Example Labs", domain: "example.org", owner_id: ADMIN.id });
    await until(() => text().includes("Example Labs"), "new row");
  });

  it("edits a person in the detail panel with a PATCH of the changed fields", async () => {
    await render();
    await tab("People");
    const row = await until(() => [...document.querySelectorAll<HTMLElement>("tr.ui-row--link")].find((r) => r.textContent?.includes("Ada Example")), "person row");
    expect(row.textContent).toContain("Example Corp");
    await click(row);
    const panel = await until(openDialog, "panel");
    await type(field("Job title", panel) as HTMLInputElement, "");
    await type(field("Phone", panel) as HTMLInputElement, "+1 555 0100");
    await click(button("Save", panel) as HTMLButtonElement);
    const patch = await until(() => calls.find((c) => c.method === "PATCH" && c.path === "/api/v1/crm/people/pe1"), "patch");
    expect(patch.body).toEqual({ job_title: null, phone: "+1 555 0100" });
  });

  it("pages a long list with Show more (cursor=)", async () => {
    store.companies = Array.from({ length: 130 }, (_, i) => ({ id: `c${i + 1}`, name: `Example ${String(i + 1).padStart(3, "0")}`, domain: null, ...stamp }));
    await render();
    await tab("Companies");
    await until(() => text().includes("Example 100"), "first page");
    expect(text()).not.toContain("Example 101");
    await click(button("Show more") as HTMLButtonElement);
    await until(() => text().includes("Example 130"), "second page");
    expect(calls.some((c) => c.path === "/api/v1/crm/companies" && c.query.get("cursor") === "100")).toBe(true);
    expect(button("Show more")).toBeNull();
  });

  it("shows a company's people and deals in its panel", async () => {
    await render();
    await tab("Companies");
    const row = await until(() => [...document.querySelectorAll<HTMLElement>("tr.ui-row--link")].find((r) => r.textContent?.includes("Example Corp")), "row");
    await click(row);
    const panel = await until(openDialog, "panel");
    const related = await until(() => panel.querySelector<HTMLElement>(".crm-related"), "related");
    await until(() => related.textContent?.includes("Example renewal"), "deal");
    expect(related.textContent).toContain("Ada Example");
    expect(related.textContent).not.toContain("Example pilot");
    // The server narrows the lists to the company, so the panel stays right past one page of records.
    const narrowed = calls.filter((c) => c.method === "GET" && ["/api/v1/crm/people", "/api/v1/crm/deals"].includes(c.path) && c.query.get("company_id") === "c1");
    expect(narrowed.map((c) => c.path).toSorted()).toEqual(["/api/v1/crm/deals", "/api/v1/crm/people"]);
  });

  it("deletes a company after a confirm", async () => {
    await render();
    await tab("Companies");
    const row = await until(() => [...document.querySelectorAll<HTMLElement>("tr.ui-row--link")].find((r) => r.textContent?.includes("Example Corp")), "row");
    await click(row);
    const panel = await until(openDialog, "panel");
    await click(button("Delete", panel) as HTMLButtonElement);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    const confirm = await until(() => document.querySelector<HTMLElement>("dialog[role=alertdialog][open]"), "confirm");
    await click(button("Delete", confirm) as HTMLButtonElement);
    await until(() => calls.find((c) => c.method === "DELETE" && c.path === "/api/v1/crm/companies/c1"), "delete");
    await until(() => text().includes("No companies yet"), "gone");
    await until(() => text().includes("Example Corp was deleted"), "toast");
  });

  it("lists, adds and deletes a record's notes", async () => {
    await render();
    await tab("Companies");
    const row = await until(() => [...document.querySelectorAll<HTMLElement>("tr.ui-row--link")].find((r) => r.textContent?.includes("Example Corp")), "row");
    await click(row);
    const panel = await until(openDialog, "panel");
    await until(() => panel.textContent?.includes("First call went well."), "note");
    // A note's time reads like the rest of the app (Dec 1, 3:04 PM), not as a raw ISO date.
    expect(panel.querySelector(".crm-note .crm-muted")?.textContent).toBe(formatDateTime(T));
    const list = calls.find((c) => c.method === "GET" && c.path === "/api/v1/crm/notes");
    expect(list?.query.get("company_id")).toBe("c1");
    await type(panel.querySelector<HTMLTextAreaElement>("textarea[aria-label='New note']") as HTMLTextAreaElement, "Send the proposal.");
    await click(button("Add note", panel) as HTMLButtonElement);
    const post = await until(() => calls.find((c) => c.method === "POST" && c.path === "/api/v1/crm/notes"), "add note");
    expect(post.body).toMatchObject({ body: "Send the proposal.", company_id: "c1" });
    await until(() => panel.textContent?.includes("Send the proposal."), "new note");
    await click(panel.querySelector<HTMLButtonElement>("button[aria-label='Delete note']") as HTMLButtonElement);
    await click(button("Delete", await until(() => document.querySelector<HTMLElement>("dialog[role=alertdialog][open]"), "note confirm")) as HTMLButtonElement);
    await until(() => calls.find((c) => c.method === "DELETE" && c.path === "/api/v1/crm/notes/n1"), "delete note");
    await until(() => !panel.textContent?.includes("First call went well."), "note gone");
  });
});

describe("crm page: speed", () => {
  it("shows the records without waiting for the status", async () => {
    store.holdStatus = true;
    await render();
    await until(() => document.querySelector("[aria-label='Deals by stage']") && text().includes("Example renewal"), "board before the status");
    expect(asked()).toBe(1);
  });

  it("swaps to the not-set-up screen when the status that ran in parallel says off", async () => {
    store.state = "off";
    store.unavailable = true;
    await render();
    await until(() => text().includes("CRM is not installed yet"), "not installed");
  });

  it("asks the status again when the records answer crm_unavailable, and shows the plain words if it is ready", async () => {
    store.unavailable = true;
    await render();
    await until(() => text().includes("CRM is not answering right now. Try again in a moment."), "plain error");
    expect(asked()).toBeGreaterThan(1);
  });

  it("names the company on a card", async () => {
    await render();
    await until(() => document.querySelector("[data-stage=screening]")?.textContent?.includes("Example Corp"), "company name");
  });

  it("says when the board stops at its cap", async () => {
    store.endless = true;
    const { ALL_PAGES } = await import("./api");
    await render();
    await until(() => text().includes("Showing the first 5000 deals."), "cap note", 5000);
    expect(calls.filter((c) => c.path === "/api/v1/crm/deals").length).toBe(ALL_PAGES);
  });
});

async function openDeal() {
  await render();
  const card = await until(() => [...document.querySelectorAll<HTMLElement>(".crm-card__open")].find((b) => b.textContent?.includes("Example pilot")), "card");
  await click(card);
  return until(openDialog, "panel");
}

describe("crm page: picker", () => {
  it("asks the server for 20 matches as you type and sets the chosen id", async () => {
    store.companies.push({ id: "c2", name: "Globex Example", domain: "globex.example.com", ...stamp });
    const panel = await openDeal();
    const before = calls.length;
    const box = field("Company", panel) as HTMLInputElement;
    expect(box.getAttribute("role")).toBe("combobox");
    await act(async () => box.focus());
    await type(box, "glo");
    const option = await until(() => [...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => o.textContent?.includes("Globex Example")), "option");
    const search = calls.find((c) => c.path === "/api/v1/crm/companies" && c.query.get("q") === "glo");
    expect(search?.query.get("limit")).toBe("20");
    expect(calls.slice(before).some((c) => c.path === "/api/v1/crm/companies" && c.query.get("limit") === "200")).toBe(false);
    await click(option);
    await click(button("Save", panel) as HTMLButtonElement);
    const patch = await until(() => calls.find((c) => c.method === "PATCH" && c.path === "/api/v1/crm/deals/d2"), "patch");
    expect(patch.body).toEqual({ company_id: "c2" });
  });

  it("picks with the keyboard and clears with None", async () => {
    const panel = await openDeal();
    const box = field("Company", panel) as HTMLInputElement;
    await act(async () => box.focus());
    await type(box, "exa");
    await until(() => document.querySelector("[role=option]:nth-child(2)"), "options");
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await until(() => (field("Company", panel) as HTMLInputElement).value === "Example Corp", "chosen name");
    await click(field("Company", panel) as HTMLInputElement);
    await click(await until(() => [...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => o.textContent === "None"), "none"));
    expect((field("Company", panel) as HTMLInputElement).value).toBe("");
  });

  it("shows the current choice by reading that one record when the deal carries no name", async () => {
    store.companies.push({ id: "c3", name: "Initech Example", domain: null, ...stamp });
    store.deals[0] = { ...store.deals[0], company_id: "c3" } as Row;
    await render();
    const card = await until(() => [...document.querySelectorAll<HTMLElement>(".crm-card__open")].find((b) => b.textContent?.includes("Example renewal")), "card");
    await click(card);
    const panel = await until(openDialog, "panel");
    await until(() => (field("Company", panel) as HTMLInputElement).value === "Initech Example", "name");
    expect(calls.some((c) => c.path === "/api/v1/crm/companies/c3")).toBe(true);
  });
});

describe("crm page: notes", () => {
  it("asks before it deletes a note", async () => {
    await render();
    await tab("Companies");
    const row = await until(() => [...document.querySelectorAll<HTMLElement>("tr.ui-row--link")].find((r) => r.textContent?.includes("Example Corp")), "row");
    await click(row);
    const panel = await until(openDialog, "panel");
    await until(() => panel.textContent?.includes("First call went well."), "note");
    await click(panel.querySelector<HTMLButtonElement>("button[aria-label='Delete note']") as HTMLButtonElement);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    const confirm = await until(() => document.querySelector<HTMLElement>("dialog[role=alertdialog][open]"), "confirm");
    expect(confirm.textContent).toContain("Delete this note?");
    await click(button("Cancel", confirm) as HTMLButtonElement);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await click(panel.querySelector<HTMLButtonElement>("button[aria-label='Delete note']") as HTMLButtonElement);
    const again = await until(() => document.querySelector<HTMLElement>("dialog[role=alertdialog][open]"), "confirm again");
    await click(button("Delete", again) as HTMLButtonElement);
    await until(() => calls.find((c) => c.method === "DELETE" && c.path === "/api/v1/crm/notes/n1"), "delete note");
  });
});

const card = (name: string) => [...document.querySelectorAll<HTMLElement>(".crm-card__open")].find((b) => b.textContent?.includes(name)) ?? null;
/** Types into a shared people picker and picks the owner from its list. */
async function pickOwner(scope: ParentNode, label: string, query: string) {
  await type((await until(() => field(label, scope), `${label} picker`)) as HTMLInputElement, query);
  const option = await until(() => [...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => o.textContent?.includes(OWNER.name)), "owner option");
  await click(option);
}
async function openDealNamed(name: string): Promise<HTMLDialogElement> {
  await click(await until(() => card(name), `${name} card`));
  return until(openDialog, "panel");
}

describe("crm page: owner", () => {

  it("shows a deal's owner by name on its card, never the id", async () => {
    await render();
    const board = await until(() => document.querySelector<HTMLElement>("[aria-label='Deals by stage']"), "board");
    const screening = await until(() => board.querySelector<HTMLElement>("[data-stage=screening]"), "screening");
    await until(() => screening.textContent?.includes(OWNER.name), "owner on the card");
    expect(screening.querySelector(`[aria-label='Owner: ${OWNER.name}']`)).not.toBeNull();
    expect(board.querySelector("[data-stage=new] .crm-owner")).toBeNull();
    expect(board.textContent).not.toContain(OWNER.id);
  });

  it("shows each company's owner by name in the companies list", async () => {
    await render();
    await tab("Companies");
    const row = await until(() => [...document.querySelectorAll<HTMLElement>("tr.ui-row--link")].find((r) => r.textContent?.includes("Example Corp")), "row");
    await until(() => row.textContent?.includes(OWNER.name), "owner column");
    expect([...document.querySelectorAll("th")].map((h) => h.textContent)).toContain("Owner");
    expect(row.textContent).not.toContain(OWNER.id);
  });

  it("makes the person who adds a deal its owner by default (owner_id)", async () => {
    await render();
    const dialog = await openAdd("Add deal");
    await until(() => dialog.querySelector(".ui-people")?.textContent?.includes(ADMIN.name), "me as the owner");
    await type(field("Name", dialog) as HTMLInputElement, "Example expansion");
    await click(button("Add", dialog) as HTMLButtonElement);
    const post = await until(() => calls.find((c) => c.method === "POST" && c.path === "/api/v1/crm/deals"), "create");
    expect(post.body).toMatchObject({ name: "Example expansion", owner_id: ADMIN.id });
  });

  it("changes a deal's owner with the shared people picker (PATCH owner_id)", async () => {
    await render();
    const panel = await openDealNamed("Example pilot");
    await pickOwner(panel, "Owner", "Lin");
    await click(button("Save", panel) as HTMLButtonElement);
    const patch = await until(() => calls.find((c) => c.method === "PATCH" && c.path === "/api/v1/crm/deals/d2"), "patch");
    expect(patch.body).toEqual({ owner_id: OWNER.id });
  });

  it("clears a deal's owner with null", async () => {
    await render();
    const panel = await openDealNamed("Example renewal");
    await click(await until(() => button(`Remove ${OWNER.name}`, panel), "remove owner"));
    await click(button("Save", panel) as HTMLButtonElement);
    const patch = await until(() => calls.find((c) => c.method === "PATCH" && c.path === "/api/v1/crm/deals/d1"), "patch");
    expect(patch.body).toEqual({ owner_id: null });
  });

  it("filters the deals board by owner with owner_id=", async () => {
    await render();
    await until(() => card("Example pilot"), "board");
    await pickOwner(document, "Filter by owner", "Lin");
    await until(() => calls.find((c) => c.path === "/api/v1/crm/deals" && c.query.get("owner_id") === OWNER.id), "filtered board");
    await until(() => !card("Example pilot") && card("Example renewal"), "only the owner's deal");
  });

  it("filters the companies list by owner with owner_id=", async () => {
    store.companies.push({ id: "c2", name: "Example Labs", domain: null, owner_id: null, ...stamp });
    await render();
    await tab("Companies");
    await until(() => text().includes("Example Labs"), "both companies");
    await pickOwner(document, "Filter by owner", "Lin");
    await until(() => calls.find((c) => c.path === "/api/v1/crm/companies" && c.query.get("owner_id") === OWNER.id), "filtered list");
    await until(() => !text().includes("Example Labs") && text().includes("Example Corp"), "only the owner's company");
  });

  it("shows an invalid_field on owner_id under the owner picker", async () => {
    store.refuseOwner = true;
    await render();
    const dialog = await openAdd("Add deal");
    await type(field("Name", dialog) as HTMLInputElement, "Example deal");
    await click(button("Add", dialog) as HTMLButtonElement);
    const error = await until(() => dialog.querySelector<HTMLElement>("[role=alert]"), "owner error");
    const owner = error.closest(".ui-field");
    expect(owner?.querySelector(".ui-field__label")?.firstChild?.textContent).toBe("Owner");
    expect(owner?.querySelector(".ui-people")).not.toBeNull();
    expect(field("Owner", dialog)?.getAttribute("aria-invalid")).toBe("true");
    expect(openDialog()).toBe(dialog);
  });
});
