// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../../api/client";
import { type Transport, webTransport } from "../../../api/transport";
import type { ServerModule } from "../../../shell/nav";
import { RouterProvider } from "../../../shell/router";
import { SessionProvider } from "../../../shell/session";
import { ToastProvider } from "../../../ui";
import { createFakeSign, type FakeSign } from "../fake";
import SignPage from "../index";
import { parseRoute } from "../routes";
import { STARTER_HTML } from "./fake";
import { NO_COMPANY_FIX } from "./send";

vi.mock("../pdf", () => ({
  openPdf: async () => ({
    pageCount: 1,
    page: async () => ({ width: 612, height: 792, render: async () => undefined }),
    destroy: () => undefined,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const SIGN_ON: ServerModule[] = [{ id: "sign", name: "Sign", enabled: true, kind: "built_in" }];

function transport(fake: FakeSign): Transport {
  return {
    ...webTransport,
    request: async (method, path, headers, body) => {
      const url = new URL(path, "http://app.test");
      if (url.pathname === "/api/modules") return { status: 200, contentType: "application/json", body: encode({ items: SIGN_ON }) };
      if (url.pathname.startsWith("/api/v1/sign")) return fake.request(method, path, headers, body);
      return { status: 404, contentType: "application/json", body: encode({ error: { code: "not_found", message: "Not found" } }) };
    },
    stream: () => () => undefined,
  };
}

const ADMIN = { id: "p-1", email: "alice@example.com", name: "Alice Test", roles: ["admin"], permissions: [] as string[], photo_url: null };
const MEMBER = { ...ADMIN, roles: ["member"], permissions: ["sign:read", "sign:write"] };

let root: Root | null = null;
let fake: FakeSign;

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
            <SignPage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return host;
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

const byText = (selector: string, text: string | RegExp, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLElement>(selector)].find((element) =>
    typeof text === "string" ? element.textContent?.trim() === text : text.test(element.textContent ?? ""),
  ) ?? null;
const button = (text: string | RegExp, scope: ParentNode = document) => byText("button", text, scope);
const dialog = () => document.querySelector<HTMLDialogElement>("dialog[open]");
const calls = (method: string, pattern: RegExp) => fake.calls.filter((call) => call.method === method && pattern.test(call.path));

async function click(element: Element) {
  await act(async () => (element as HTMLElement).click());
  await wait(10);
}

async function typeInto(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(10);
}

/** A label's own words, without its "Required" or "Optional" mark. */
const words = (element: HTMLLabelElement) =>
  [...element.childNodes]
    .filter((node) => !(node instanceof HTMLElement && node.classList.contains("ui-field__mark")))
    .map((node) => node.textContent)
    .join("")
    .trim();

function input(label: string, scope: ParentNode = document): HTMLInputElement {
  const found = [...scope.querySelectorAll<HTMLLabelElement>("label")].find((element) => words(element) === label);
  const id = found?.htmlFor;
  const control = (id ? document.getElementById(id) : found?.querySelector("input")) as HTMLInputElement | null;
  if (!control) throw new Error(`no input labelled ${label}`);
  return control;
}

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}
function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = closeDialog;
  fake = createFakeSign();
  useTransport(transport(fake));
});

afterEach(() => {
  useTransport(webTransport);
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("nda routes", () => {
  it("reads the NDA app routes", () => {
    expect(parseRoute("/sign/nda")).toEqual({ view: "ndas" });
    expect(parseRoute("/sign/nda/mnda")).toEqual({ view: "nda", kind: "mnda" });
    expect(parseRoute("/sign/nda/nda")).toEqual({ view: "nda", kind: "nda" });
    expect(parseRoute("/sign/nda/other")).toEqual({ view: "unknown" });
    expect(parseRoute("/sign/nda/mnda/x")).toEqual({ view: "unknown" });
  });
});

describe("the NDA tab", () => {
  it("lists the NDA and the MNDA as starters, with our side for admins", async () => {
    await render("/sign/nda");
    await until(() => byText("h2", /One-Way NDA/), "the NDA card");
    expect(byText("h2", /Mutual Non-Disclosure Agreement/)).not.toBeNull();
    expect([...document.querySelectorAll(".ui-badge")].map((b) => b.textContent)).toEqual(["Starter", "Starter"]);
    expect(document.body.textContent).toContain("free to use under CC BY 4.0.");
    await until(() => byText("h2", "Our side"), "the settings card");
    // nothing to save until something changed, as in the wording editor
    expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
    await typeInto(input("Our company"), "Example Labs");
    await click(button("Save") as HTMLElement);
    await until(() => calls("PUT", /\/nda-settings$/).length > 0, "the settings save");
    expect(calls("PUT", /\/nda-settings$/)[0]?.body).toEqual({ company: "Example Labs", signer_name: null, signer_email: null });
  });

  it("lets people who send see and send, but not edit or delete", async () => {
    fake.info.can = { read: true, write: true, admin: false };
    await render("/sign/nda", MEMBER);
    await until(() => byText("h2", /One-Way NDA/), "the NDA card");
    expect(button("View")).not.toBeNull();
    expect(button("Edit")).toBeNull();
    expect(document.querySelector('[aria-label="Delete the NDA"]')).toBeNull();
    expect(byText("h2", "Our side")).toBeNull();
    expect(button("Send")).not.toBeNull();
  });

  it("tells someone who is not an admin to ask one when an NDA is missing", async () => {
    fake.info.can = { read: true, write: true, admin: false };
    fake.nda.docs.delete("nda");
    await render("/sign/nda", MEMBER);
    await until(() => byText("p", /There is none yet/), "the missing NDA");
    expect(byText("p", /There is none yet/)?.textContent).toContain("Ask an admin to create one.");
    expect(button("Create from starter")).toBeNull();
  });

  it("deletes the NDA and creates it again from the starter", async () => {
    await render("/sign/nda");
    await until(() => document.querySelector('[aria-label="Delete the NDA"]'), "the delete button");
    await click(document.querySelector('[aria-label="Delete the NDA"]') as HTMLElement);
    await click(button("Delete", dialog() as HTMLElement) as HTMLElement);
    await until(() => button("Create from starter"), "the create button");
    expect(calls("DELETE", /\/nda\/nda$/)).toHaveLength(1);
    await click(button("Create from starter") as HTMLElement);
    await until(() => byText("h2", /One-Way NDA/), "the NDA again");
    expect(calls("POST", /\/nda$/)[0]?.body).toEqual({ kind: "nda" });
  });
});

describe("send an NDA", () => {
  it("sends an MNDA in one click and opens the document, which keeps the wording as sent", async () => {
    await render("/sign");
    await click(await until(() => button("Send NDA"), "the send button"));
    const box = await until(() => dialog(), "the dialog");
    await click(byText("label", /MNDA/, box) as HTMLElement);
    await typeInto(input("Name", box), "Jordan Example");
    await typeInto(input("Email", box), "jordan@example.com");
    await typeInto(input("Company", box), "Example Corp");
    await click(button("Send MNDA", box) as HTMLElement);
    await until(() => calls("POST", /\/nda\/mnda\/send$/).length > 0, "the send");
    expect(calls("POST", /\/nda\/mnda\/send$/)[0]?.body).toEqual({
      counterparty_name: "Jordan Example",
      counterparty_email: "jordan@example.com",
      counterparty_company: "Example Corp",
    });
    await until(() => window.location.pathname.startsWith("/sign/documents/doc-"), "the document page");
    await until(() => byText("h2", "Sent as MNDA"), "the sent copy");
    expect(document.body.textContent).toContain("Jordan Example, Example Corp");

    // Editing the wording afterwards leaves the copy as it was sent.
    const current = fake.nda.docs.get("mnda");
    if (current) fake.nda.docs.set("mnda", { ...current, html: "<h1>Changed</h1>" });
    await click(button("Wording as sent") as HTMLElement);
    const shown = await until(() => dialog()?.querySelector(".nda-doc__body"), "the wording");
    expect(shown.textContent).toContain("Mutual Non-Disclosure Agreement");
    expect(shown.textContent).not.toContain("Changed");
    expect(shown.getAttribute("contenteditable")).toBe("false");
    // The fields show the values that went out.
    expect(shown.querySelector('[data-field="effective_date"]')?.textContent).toBe("December 20, 2026");
  });

  it("shows why a send failed and sends nothing twice", async () => {
    await render("/sign/nda");
    await until(() => byText("h2", /One-Way NDA/), "the NDA card");
    await click(button("Send") as HTMLElement);
    const box = await until(() => dialog(), "the dialog");
    await click(button("Send NDA", box) as HTMLElement);
    expect(box.querySelector("[role=alert]")).not.toBeNull();
    expect(calls("POST", /\/send$/)).toHaveLength(0);
    await typeInto(input("Name", box), "Jordan Example");
    await typeInto(input("Email", box), "nope");
    await typeInto(input("Company", box), "Example Corp");
    await click(button("Send NDA", box) as HTMLElement);
    await until(() => calls("POST", /\/send$/).length === 1 && box.querySelector("[role=alert]"), "the error");
    expect(dialog()).toBe(box);
    expect(window.location.pathname).toBe("/sign/nda");
  });
});

describe("send an NDA with no company set", () => {
  it("says where to set it up front and opens the setting for admins", async () => {
    fake.nda.settings = { ...fake.nda.settings, company: null, company_default: null };
    await render("/sign/nda");
    await until(() => byText("h2", /One-Way NDA/), "the NDA card");
    await click(button("Send") as HTMLElement);
    const box = await until(() => dialog(), "the dialog");
    await until(() => byText("p", NO_COMPANY_FIX, box), "the line saying where to set our company");
    expect((button("Send NDA", box) as HTMLButtonElement).disabled).toBe(true);
    await click(button("Open NDA settings", box) as HTMLElement);
    expect(dialog()).toBeNull();
    expect(window.location.pathname).toBe("/sign/nda");
    const field = await until(() => byText("h2", "Our side") && input("Our company"), "the settings card");
    expect(document.activeElement).toBe(field);
    expect(calls("POST", /\/send$/)).toHaveLength(0);
  });

  it("tells people who are not admins to ask an admin", async () => {
    fake.info.can = { read: true, write: true, admin: false };
    fake.nda.settings = { ...fake.nda.settings, company: null, company_default: null };
    await render("/sign", MEMBER);
    await click(await until(() => button("Send NDA"), "the send button"));
    const box = await until(() => dialog(), "the dialog");
    await until(() => byText("p", NO_COMPANY_FIX, box), "the line saying where to set our company");
    expect(byText("p", "Ask an admin to set it.", box)).not.toBeNull();
    expect(button("Open NDA settings", box)).toBeNull();
    expect((button("Send NDA", box) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the same line when the server refuses a send for want of our company", async () => {
    await render("/sign/nda");
    await until(() => byText("h2", /One-Way NDA/), "the NDA card");
    await click(button("Send") as HTMLElement);
    const box = await until(() => dialog(), "the dialog");
    await until(() => calls("GET", /\/nda-settings$/).length > 0, "the settings read");
    await wait(20);
    fake.nda.settings = { ...fake.nda.settings, company: null, company_default: null };
    await typeInto(input("Name", box), "Jordan Example");
    await typeInto(input("Email", box), "jordan@example.com");
    await typeInto(input("Company", box), "Example Corp");
    await click(button("Send NDA", box) as HTMLElement);
    await until(() => byText("p", NO_COMPANY_FIX, box), "the line after the refusal");
    expect(button("Open NDA settings", box)).not.toBeNull();
    expect((button("Send NDA", box) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the wording editor", () => {
  it("shows fields as fields, inserts one, saves, previews and resets to the starter", async () => {
    await render("/sign/nda/mnda");
    const body = await until(() => document.querySelector<HTMLElement>(".nda-doc__body"), "the editor");
    await until(() => body.querySelector(".nda-field"), "a field");
    expect(body.querySelector('.nda-field[data-field="effective_date"]')?.textContent).toBe("Effective date");
    expect(body.querySelector("[data-signatures]")).not.toBeNull();
    expect((button("Save") as HTMLButtonElement).disabled).toBe(true);

    await click(button("Field") as HTMLElement);
    await click(await until(() => byText("[role=menuitem]", "Counterparty company"), "the field menu"));
    await until(() => body.querySelector('.nda-field[data-field="counterparty_company"]'), "the new field");
    expect((button("Save") as HTMLButtonElement).disabled).toBe(false);
    await click(button("Save") as HTMLElement);
    await until(() => calls("PATCH", /\/nda\/mnda$/).length > 0, "the save");
    const saved = calls("PATCH", /\/nda\/mnda$/)[0]?.body as { html: string; title: string };
    expect(saved.title).toBe("Mutual Non-Disclosure Agreement");
    expect(saved.html).toContain('data-field="counterparty_company"');
    expect(saved.html).toContain('data-field="effective_date"');
    expect(saved.html).toContain("data-signatures");
    await until(() => byText(".ui-badge", "Starter, edited"), "the edited badge");

    await typeInto(input("Counterparty company"), "Example Corp");
    await click(button("Update preview") as HTMLElement);
    await until(() => calls("POST", /\/nda\/mnda\/preview/).some((c) => (c.body as { values?: object }).values !== undefined && Object.keys((c.body as { values: object }).values).length > 0), "the preview");
    const preview = calls("POST", /\/nda\/mnda\/preview/).at(-1)?.body as { html: string; values: object };
    expect(preview.values).toEqual({ counterparty_company: "Example Corp" });
    expect(preview.html).toContain('data-field="counterparty_company"');

    await click(button("Reset to starter") as HTMLElement);
    await click(button("Reset", dialog() as HTMLElement) as HTMLElement);
    await until(() => calls("POST", /\/nda\/mnda\/reset$/).length > 0, "the reset");
    await until(() => byText(".ui-badge", "Starter"), "the starter badge");
    expect(body.querySelector('.nda-field[data-field="counterparty_company"]')).toBeNull();
    expect(fake.nda.docs.get("mnda")?.html).toBe(STARTER_HTML.mnda);
  });

  it("is read only for people who are not admins", async () => {
    fake.info.can = { read: true, write: true, admin: false };
    await render("/sign/nda/nda", MEMBER);
    const body = await until(() => document.querySelector<HTMLElement>(".nda-doc__body"), "the editor");
    expect(body.getAttribute("contenteditable")).toBe("false");
    expect(button("Save")).toBeNull();
    expect(document.querySelector("[role=toolbar][aria-label=Formatting]")).toBeNull();
    expect(button("Update preview")).not.toBeNull();
  });
});
