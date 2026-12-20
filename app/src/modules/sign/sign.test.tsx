// @vitest-environment happy-dom
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../api/client";
import { type Transport, webTransport } from "../../api/transport";
import { forgetGates } from "../../shell/gate";
import type { ServerModule } from "../../shell/nav";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { adminTiming } from "./admin";
import { type Draft, fieldInputs, moveBy, placeField, recipientInputs, reorder, resizeBy, savedIds } from "./draft";
import { createFakeSign, type FakeSign } from "./fake";
import SignPage from "./index";
import { Properties } from "./panel";
import { parseRoute } from "./routes";

vi.mock("./pdf", () => ({
  openPdf: async () => ({
    pageCount: 2,
    page: async () => ({ width: 612, height: 792, render: async () => undefined }),
    destroy: () => undefined,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const answer = (status: number, data: unknown) => ({ status, contentType: "application/json", body: encode(data) });
const SIGN_ON: ServerModule[] = [{ id: "sign", name: "Sign", enabled: true, kind: "built_in" }];

let pushEvent: ((text: string) => void) | null = null;

function transport(fake: FakeSign, modules: ServerModule[] = SIGN_ON): Transport {
  return {
    ...webTransport,
    request: async (method, path, headers, body) => {
      const url = new URL(path, "http://app.test");
      if (url.pathname === "/api/modules") return answer(200, { items: modules });
      if (url.pathname.startsWith("/api/v1/sign")) return fake.request(method, path, headers, body);
      return answer(404, { error: { code: "not_found", message: "Not found" } });
    },
    stream: (path, _headers, onText) => {
      if (path.endsWith("/sign/events")) pushEvent = onText;
      return () => {
        pushEvent = null;
      };
    },
  };
}

const ADMIN = { id: "p-1", email: "alice@example.com", name: "Alice Test", roles: ["admin"], permissions: [] as string[], photo_url: null };
const MEMBER = { ...ADMIN, roles: ["member"], permissions: ["sign:read", "sign:write"] };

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
            <SignPage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return host;
}

function unmount() {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until<T>(find: () => T | null | undefined | false, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 4000)}`);
    await wait(20);
  }
}

const byText = (selector: string, text: string | RegExp, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLElement>(selector)].find((element) =>
    typeof text === "string" ? element.textContent?.trim() === text : text.test(element.textContent ?? ""),
  ) ?? null;
const byLabel = (label: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[aria-label="${CSS.escape(label)}"]`);
const button = (text: string | RegExp, scope: ParentNode = document) => byText("button", text, scope);

async function click(element: Element, init?: MouseEventInit) {
  await act(async () => {
    if (init) element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
    else (element as HTMLElement).click();
  });
  await wait(10);
}

async function press(element: Element, key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
  await wait(10);
}

async function pointer(element: Element, type: string, x: number, y: number) {
  await act(async () => {
    element.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1 }));
  });
}

async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(10);
}

/** The input a visible label names. */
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
  const control = (id ? document.getElementById(id) : found?.querySelector("input, textarea, select")) as HTMLInputElement | null;
  if (!control) throw new Error(`no input labelled ${label}`);
  return control;
}

const rows = () => [...document.querySelectorAll<HTMLTableRowElement>("table[aria-label=Documents] tbody tr")];
const dialog = () => document.querySelector<HTMLDialogElement>("dialog[open]");

async function violations(scope: Element) {
  const result = await axe.run(scope, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
  return result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`);
}

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}
function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

const calls = (fake: FakeSign, method: string, pattern: RegExp) => fake.calls.filter((call) => call.method === method && pattern.test(call.path));

let fake: FakeSign;
let copied: string[];

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = closeDialog;
  copied = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
  adminTiming.pollMs = 20;
  forgetGates();
  fake = createFakeSign();
  useTransport(transport(fake));
});

afterEach(() => {
  useTransport(webTransport);
  unmount();
});

describe("routes", () => {
  it("reads every app route of the contract", () => {
    expect(parseRoute("/sign")).toEqual({ view: "documents" });
    expect(parseRoute("/sign/documents/a%2Fb")).toEqual({ view: "document", id: "a/b" });
    expect(parseRoute("/sign/documents/x/edit")).toEqual({ view: "document-edit", id: "x" });
    expect(parseRoute("/sign/templates")).toEqual({ view: "templates" });
    expect(parseRoute("/sign/templates/t")).toEqual({ view: "template", id: "t" });
    expect(parseRoute("/sign/templates/t/edit")).toEqual({ view: "template-edit", id: "t" });
    expect(parseRoute("/sign/admin")).toEqual({ view: "admin" });
    expect(parseRoute("/sign/elsewhere")).toEqual({ view: "unknown" });
  });
});

describe("draft", () => {
  it("keeps fields on the page and writes recipients, then fields by saved id", () => {
    const field = placeField("signature", "new-a", 2, 99, 99);
    expect(field.x + field.width).toBeLessThanOrEqual(100);
    expect(field.y + field.height).toBeLessThanOrEqual(100);
    expect(moveBy(field, -200, 0).x).toBe(0);
    expect(resizeBy({ ...field, x: 10, y: 10 }, 5, 1).width).toBe(field.width + 5);
    expect(reorder(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    const draft: Draft = {
      order: "sequential",
      recipients: [
        { key: "new-a", id: null, name: " Ada ", email: "ada@example.org", role: "signer" },
        { key: "7", id: "7", name: "Bo", email: "bo@example.org", role: "approver" },
      ],
      fields: [field],
    };
    expect(recipientInputs(draft)).toEqual([
      { name: "Ada", email: "ada@example.org", role: "signer", order: 1 },
      { id: "7", name: "Bo", email: "bo@example.org", role: "approver", order: 2 },
    ]);
    const ids = savedIds(draft, [{ id: "7", name: "Bo", email: "bo@example.org", role: "approver", order: 2 }, { id: "9", name: "Ada", email: "ada@example.org", role: "signer", order: 1 }], "sequential");
    expect(ids.get("new-a")).toBe("9");
    expect(fieldInputs(draft, ids)[0]).toMatchObject({ recipient_id: "9", type: "signature", page: 2, required: true });
    expect(fieldInputs(draft, new Map())[0]).toMatchObject({ recipient_email: "ada@example.org" });
  });
});

describe("Sign is not installed", () => {
  it("explains it, and sends admins to the admin page", async () => {
    fake = createFakeSign({ installed: false });
    useTransport(transport(fake));
    const host = await render("/sign");
    await until(() => byText("h2", "Sign is not installed yet"), "not installed");
    expect(document.querySelector(".ui-page-header__title")?.textContent).toBe("Sign");
    expect(button("Install Sign")).not.toBeNull();
    expect(button("Open Sign admin")).not.toBeNull();
    expect(await violations(host)).toEqual([]);
    unmount();

    await render("/sign", MEMBER);
    await until(() => byText("h2", "Sign is not installed yet"), "member view");
    expect(document.body.textContent).toContain("Ask an admin to install it.");
    expect(button("Install Sign")).toBeNull();
    expect(button("Open Sign admin")).toBeNull();
  });

  it("tells a person without Sign access who to ask", async () => {
    const inner = transport(fake);
    useTransport({
      ...inner,
      request: (method, path, headers, body) =>
        path.startsWith("/api/v1/sign/info") ? Promise.resolve(answer(403, { error: { code: "forbidden", message: "no" } })) : inner.request(method, path, headers, body),
    });
    await render("/sign", { ...MEMBER, permissions: [] });
    await until(() => byText("h2", "You have no access to Sign yet"), "no access");
    expect(document.body.textContent).toContain("Ask an admin to give you Sign access in Access.");
  });

  it("installs from the not-installed page and waits while it installs", async () => {
    fake = createFakeSign({ installed: false, installPolls: 4 });
    useTransport(transport(fake));
    await render("/sign");
    await click(await until(() => button("Install Sign"), "install button"));
    expect(calls(fake, "POST", /\/admin\/install$/)).toHaveLength(1);
  });

  it("says what to do at an address that leads nowhere", async () => {
    await render("/sign/elsewhere");
    await until(() => byText(".ui-empty__title", "Nothing here"), "the empty state");
    expect(document.querySelector(".ui-empty__body")?.textContent).toContain("Open Documents");
    expect(byText("a", "Go to documents")).not.toBeNull();
  });

  it("installs from the admin page, following progress until it is ready", async () => {
    fake = createFakeSign({ installed: false, installPolls: 4 });
    useTransport(transport(fake));
    const host = await render("/sign/admin");
    const install = await until(() => button("Install Sign"), "install button");
    expect(await violations(host)).toEqual([]);
    await click(install);
    await until(() => byText("[role=status]", /Pulling the image|Starting the signing service/), "progress");
    expect(calls(fake, "POST", /\/admin\/install$/)).toHaveLength(1);
    await until(() => byText("dd", "Installed and on"), "installed");
    expect(calls(fake, "GET", /\/admin\/status$/).length).toBeGreaterThanOrEqual(3);
    expect(document.body.textContent).toContain("Self-signed");
  });

  it("shows a calm notice while Sign is off", async () => {
    fake.info.enabled = false;
    await render("/sign", MEMBER);
    await until(() => byText("h2", "Sign is turned off"), "off notice");
  });
});

/** Holds sign.info until `open`, then answers it with `reply` (or the fake's own answer); records each path. */
function holdInfo(reply?: { status: number; body: unknown }) {
  const inner = transport(fake);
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
      if (bare === "/api/v1/sign/info") {
        await held;
        if (reply) return answer(reply.status, reply.body);
      }
      // The fake has no waiting list; an empty one stands in.
      if (bare === "/api/v1/sign/waiting") return answer(200, { items: [] });
      return inner.request(method, path, headers, body);
    },
  });
  return { asked, open: () => act(async () => gate.open()) };
}

async function firstVisit() {
  await render("/sign");
  await until(() => rows().length === 6, "the first visit's rows");
  unmount();
}

describe("a first visit", () => {
  it("asks for the waiting list and the documents beside info, and shows them from those requests", async () => {
    const held = holdInfo();
    await render("/sign");
    expect(held.asked).toContain("/api/v1/sign/waiting");
    expect(held.asked).toContain("/api/v1/sign/documents");
    expect(document.querySelector(".sign-skeleton")).not.toBeNull();
    await held.open();
    await until(() => rows().length === 6, "the rows");
    expect(held.asked.filter((path) => path === "/api/v1/sign/documents")).toHaveLength(1);
    expect(held.asked.filter((path) => path === "/api/v1/sign/waiting")).toHaveLength(1);
  });
});

/** Watches the page from now on; `seen()` says whether `text` was ever on it. */
function watchFor(text: string) {
  let seen = globalThis.document.body.textContent?.includes(text) ?? false;
  const observer = new MutationObserver(() => {
    if (globalThis.document.body.textContent?.includes(text)) seen = true;
  });
  observer.observe(globalThis.document.body, { childList: true, subtree: true, characterData: true });
  return {
    seen: () => {
      observer.disconnect();
      return seen;
    },
  };
}

const TITLE = "Supply agreement 2027";

describe("a second visit in the session", () => {
  it("paints the Sign frame with skeletons at once, asks for the documents beside info, and shows only this visit's", async () => {
    await firstVisit();
    const held = holdInfo();
    const title = watchFor(TITLE);
    await render("/sign");
    expect(globalThis.document.querySelector(".ui-page-header__title")?.textContent).toBe("Sign");
    expect(globalThis.document.querySelector(".sign-skeleton")).not.toBeNull();
    expect(rows()).toHaveLength(0);
    expect(held.asked).toContain("/api/v1/sign/info");
    expect(held.asked).toContain("/api/v1/sign/documents");
    expect(title.seen()).toBe(false);
    await held.open();
    await until(() => rows().length === 6, "rows from this visit");
    expect(held.asked.filter((path) => path === "/api/v1/sign/documents")).toHaveLength(1);
    expect(globalThis.document.body.textContent).toContain(TITLE);
  });

  it("switches to what info now says: not installed, or no access", async () => {
    const states: [{ status: number; body: unknown }, string][] = [
      [{ status: 404, body: { error: { code: "sign_not_installed", message: "Sign is not installed" } } }, "Sign is not installed yet"],
      [{ status: 403, body: { error: { code: "forbidden", message: "no" } } }, "You have no access to Sign yet"],
    ];
    for (const [reply, heading] of states) {
      useTransport(transport(fake));
      await firstVisit();
      const held = holdInfo(reply);
      const title = watchFor(TITLE);
      await render("/sign");
      expect(globalThis.document.querySelector(".sign-skeleton")).not.toBeNull();
      await held.open();
      await until(() => byText("h2", heading), heading);
      expect(title.seen()).toBe(false);
      unmount();
    }
  });

  it("lands on no access after the grant is revoked, without showing the last visit's documents", async () => {
    await firstVisit();
    // The grant is gone: every Sign call now answers 403.
    const inner = transport(fake);
    useTransport({
      ...inner,
      request: async (method, path, headers, body) =>
        path.startsWith("/api/v1/sign/") ? answer(403, { error: { code: "forbidden", message: "no" } }) : inner.request(method, path, headers, body),
    });
    const title = watchFor(TITLE);
    await render("/sign");
    await until(() => byText("h2", "You have no access to Sign yet"), "no access");
    expect(title.seen()).toBe(false);
    expect(rows()).toHaveLength(0);
  });

  it("switches to the off page, with no data, when info now says Sign is off", async () => {
    await firstVisit();
    const held = holdInfo({ status: 200, body: { ...fake.info, enabled: false } });
    const title = watchFor(TITLE);
    await render("/sign", ADMIN);
    await held.open();
    await until(() => byText("h2", "Sign is turned off"), "off");
    expect(title.seen()).toBe(false);
  });
});

describe("documents list", () => {
  it("lists documents with per-recipient status, filters by status with counts in the tabs, and searches", async () => {
    const host = await render("/sign");
    await until(() => rows().length === 6, "six rows");
    const pending = await until(() => byText("[role=tab]", /^Pending/), "pending tab");
    expect(pending.textContent).toContain("(2)");
    expect(byText("[role=tab]", /^All/)?.textContent).toContain("(6)");
    const nda = rows().find((row) => row.textContent?.includes("Mutual NDA"));
    expect(nda?.textContent).toContain("Ada Lovelace");
    expect(nda?.textContent).toContain("Signed");
    expect(nda?.textContent).toContain("Viewed");
    expect(await violations(host)).toEqual([]);

    await click(pending);
    await until(() => rows().length === 2, "two pending rows");
    expect(calls(fake, "GET", /\/documents$/).some((call) => call.path.endsWith("/documents"))).toBe(true);
    expect(rows().every((row) => row.textContent?.includes("Out for signature"))).toBe(true);

    await click(byText("[role=tab]", /^All/) as HTMLElement);
    await typeInto(document.querySelector<HTMLInputElement>("input[type=search]") as HTMLInputElement, "lease");
    await until(() => rows().length === 1 && rows()[0]?.textContent?.includes("Lease renewal"), "search result");
  });

  it("reloads when a live event names a document", async () => {
    await render("/sign");
    await until(() => rows().length === 6, "rows");
    const before = calls(fake, "GET", /\/documents$/).length;
    const doc = fake.documents.find((entry) => entry.id === "doc-nda");
    if (doc) doc.title = "Mutual NDA, signed copy";
    await until(() => pushEvent, "event stream");
    await act(async () => pushEvent?.('data: {"document_id":"doc-nda","actor_name":"Grace Hopper"}\n\n'));
    await until(() => rows().some((row) => row.textContent?.includes("Mutual NDA, signed copy")), "reloaded row");
    expect(calls(fake, "GET", /\/documents$/).length).toBeGreaterThan(before);
  });
});

describe("document detail", () => {
  it("copies signing links, shows the history and voids", async () => {
    const host = await render("/sign/documents/doc-nda");
    const copy = await until(() => byLabel("Copy link for Ada Lovelace"), "copy button");
    await until(() => byText("li", /Ada Lovelace signed/), "history");
    expect(await violations(host)).toEqual([]);
    await click(copy);
    expect(copied).toEqual(["https://sign.zero.example.com/sign/tok-11"]);
    expect(button("Remind")).toBeNull();
    expect(document.body.textContent).toContain("no email reminder");

    await click(button("Void") as HTMLElement);
    const reason = await until(() => dialog()?.querySelector("textarea"), "reason box");
    await typeInto(reason, "Wrong counterparty");
    await click(button("Void document", dialog() as HTMLElement) as HTMLElement);
    await until(() => byText(".ui-status", "Voided"), "voided");
    expect(calls(fake, "POST", /\/documents\/doc-nda\/void$/)[0]?.body).toEqual({ reason: "Wrong counterparty" });
    expect(button("Delete")).not.toBeNull();
  });

  it("copies every signing link at once, one line per person", async () => {
    await render("/sign/documents/doc-nda");
    await click(await until(() => byLabel("Copy all links"), "copy all"));
    expect(copied).toEqual(["Ada Lovelace — https://sign.zero.example.com/sign/tok-11\nGrace Hopper — https://sign.zero.example.com/sign/tok-12"]);
  });

  it("renames a draft", async () => {
    await render("/sign/documents/doc-supply");
    await click(await until(() => button("Rename"), "rename"));
    const box = await until(() => dialog(), "rename dialog");
    await typeInto(input("Title", box), "Supply agreement 2027, v2");
    await click(button("Rename", box) as HTMLElement);
    await until(() => byText("h1", "Supply agreement 2027, v2"), "new title");
    expect(calls(fake, "PATCH", /\/documents\/doc-supply$/)[0]?.body).toEqual({ title: "Supply agreement 2027, v2" });
  });

  it("says who waits for earlier signers and who gets a copy at the end", async () => {
    await render("/sign/documents/doc-vendor");
    await until(() => byText(".ui-status", "Gets a copy when complete"), "cc label");
    expect(byText(".ui-status", "Waiting for earlier signers")).not.toBeNull();
  });

  it("reminds email recipients", async () => {
    await render("/sign/documents/doc-vendor");
    await click(await until(() => button("Remind"), "remind"));
    await until(() => byText(".ui-toast", /Reminded 2 people/), "toast");
    expect(calls(fake, "POST", /\/doc-vendor\/remind$/)).toHaveLength(1);
  });

  it("keeps stored copies and makes, copies and revokes share links", async () => {
    const host = await render("/sign/documents/doc-offer");
    await until(() => byText("h2", "Stored copies"), "stored");
    expect(byLabel("Download signed pdf")).not.toBeNull();
    const list = await until(() => byLabel("Share links"), "shares");
    expect(list.querySelector("li")?.textContent).toMatch(/Expires in 6 days \(/);
    expect(byText(".sign-tag", "Revoked", list)).not.toBeNull();
    expect(await violations(host)).toEqual([]);
    await click(button("Create share link") as HTMLElement);
    await until(() => (byLabel("Share links")?.querySelectorAll("li").length ?? 0) === 3, "three shares");
    expect(calls(fake, "POST", /\/doc-offer\/shares$/)[0]?.body).toEqual({ expires_in_days: 7 });
    const first = byLabel("Share links")?.querySelector("li");
    await click(first?.querySelector("button") as HTMLElement);
    expect(copied[0]).toMatch(/\/api\/v1\/sign\/shared\//);
    await click(button("Revoke", first as HTMLElement) as HTMLElement);
    await click(button("Revoke", dialog() as HTMLElement) as HTMLElement);
    await until(() => (byLabel("Share links")?.querySelectorAll(".sign-tag").length ?? 0) === 2, "two revoked");
    expect(calls(fake, "DELETE", /\/shares\//)).toHaveLength(1);
    const dead = [...(byLabel("Share links")?.querySelectorAll("li") ?? [])].filter((row) => row.querySelector(".sign-tag"));
    expect(dead.every((row) => !row.querySelector("button"))).toBe(true);
  });
});

async function upload(fileName = "Supply terms.pdf") {
  await click(await until(() => button("New document"), "new document"));
  const picker = await until(() => dialog()?.querySelector<HTMLInputElement>("input[type=file]"), "file input");
  const file = new File([new Uint8Array([37, 80, 68, 70])], fileName, { type: "application/pdf" });
  await act(async () => {
    Object.defineProperty(picker, "files", { configurable: true, value: [file] });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await wait(10);
  expect(input("Title", dialog() as HTMLElement).value).toBe(fileName.replace(/\.pdf$/, ""));
  await click(button("Create and place fields") as HTMLElement);
}

const fieldButton = (name: RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button[data-field]")].find((element) => name.test(element.querySelector(".ui-visually-hidden")?.textContent ?? "")) ?? null;

function stubRect(element: Element) {
  element.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 800, right: 600, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
}

describe("upload and the field editor", () => {
  it("uploads a PDF, adds a recipient, places, moves, resizes and deletes fields, and saves recipients then fields", async () => {
    const host = await render("/sign");
    await upload();
    await until(() => window.location.pathname.endsWith("/edit"), "editor route");
    expect(calls(fake, "POST", /\/documents$/)[0]?.body).toMatchObject({ title: "Supply terms", file: "Supply terms.pdf" });
    await until(() => byText("h1", "Supply terms"), "editor title");
    await until(() => document.querySelectorAll("canvas").length === 2, "two pages");

    await click(button("Add recipient") as HTMLElement);
    await typeInto(input("Name"), "Ada Lovelace");
    await typeInto(input("Email"), "ada@example.org");

    // From the keyboard, a palette item puts the field straight onto the page.
    await click(button("Signature") as HTMLElement);
    const placed = await until(() => fieldButton(/^Signature for Ada Lovelace, page 1$/), "placed signature");
    await wait(10);
    expect(document.activeElement).toBe(placed);
    const x = Number.parseFloat(placed.style.left);
    await press(placed, "ArrowRight");
    expect(Number.parseFloat((fieldButton(/^Signature/) as HTMLElement).style.left)).toBe(x + 1);
    const width = Number.parseFloat((fieldButton(/^Signature/) as HTMLElement).style.width);
    await press(fieldButton(/^Signature/) as HTMLElement, "ArrowRight", { shiftKey: true });
    expect(Number.parseFloat((fieldButton(/^Signature/) as HTMLElement).style.width)).toBe(width + 1);
    expect(await violations(host)).toEqual([]);
    await press(fieldButton(/^Signature/) as HTMLElement, "Delete");
    expect(fieldButton(/^Signature/)).toBeNull();

    // With a mouse: pick a palette item, click the page, then drag the field.
    await click(button("Date") as HTMLElement, { detail: 1 });
    expect(button("Date")?.getAttribute("aria-pressed")).toBe("true");
    const layer = document.querySelector('[data-page="2"] .sign-layer') as HTMLElement;
    stubRect(layer);
    await click(layer, { detail: 1, clientX: 300, clientY: 400 });
    const date = await until(() => fieldButton(/^Date for Ada Lovelace, page 2$/), "placed date");
    expect(Number.parseFloat(date.style.left)).toBe(50 - 7);
    await pointer(date, "pointerdown", 300, 400);
    await pointer(date, "pointermove", 360, 480);
    await pointer(date, "pointerup", 360, 480);
    const moved = fieldButton(/^Date/) as HTMLElement;
    expect(Number.parseFloat(moved.style.left)).toBe(53);
    expect(Number.parseFloat(moved.style.top)).toBeCloseTo(58.25, 1);

    // The properties panel edits the selected field.
    await typeInto(input("Label"), "Signed on");
    expect(moved.textContent).toContain("Signed on");

    await click(button("Save") as HTMLElement);
    await until(() => byText(".ui-toast", "Saved"), "saved");
    const order = fake.calls.filter((call) => call.method === "PUT").map((call) => call.path.split("/").pop());
    expect(order).toEqual(["recipients", "fields"]);
    const saved = fake.documents[0];
    const fields = calls(fake, "PUT", /\/fields$/)[0]?.body as { fields: Array<Record<string, unknown>> };
    expect(fields.fields).toHaveLength(1);
    expect(fields.fields[0]).toMatchObject({ type: "date", page: 2, label: "Signed on", recipient_id: saved?.recipients[0]?.id });
    expect(saved?.fields).toHaveLength(1);
  });

  it("shows what stops a save beside the inputs", async () => {
    await render("/sign/documents/doc-supply/edit");
    await click(await until(() => button("Add recipient"), "add"));
    await click(button("Save") as HTMLElement);
    await until(() => byText(".ui-field__error", "Add a name."), "name error");
    expect(calls(fake, "PUT", /./)).toHaveLength(0);
  });
});

describe("send dialog", () => {
  it("shares links by default, explains why email is off, then shows each link to copy", async () => {
    const host = await render("/sign/documents/doc-supply");
    await click(await until(() => button("Send"), "send"));
    const box = await until(() => dialog(), "dialog");
    const email = box.querySelector<HTMLInputElement>('input[value="email"]');
    expect(email?.disabled).toBe(true);
    expect(box.textContent).toContain("no outgoing email");
    expect(box.querySelector<HTMLInputElement>('input[value="link"]')?.checked).toBe(true);
    expect(await violations(host)).toEqual([]);
    await click(button("Send", box) as HTMLElement);
    const copy = await until(() => byLabel("Copy link for Ada Lovelace"), "link");
    expect(calls(fake, "POST", /\/send$/)[0]?.body).toEqual({ distribution: "link" });
    await click(copy);
    expect(copied[0]).toMatch(/^https:\/\/sign\.zero\.example\.com\/sign\//);
    await click(button("Done") as HTMLElement);
    await until(() => byText(".ui-status", "Out for signature"), "pending");
  });

  it("emails recipients with a subject and message when the server has email", async () => {
    fake = createFakeSign({ email: true });
    useTransport(transport(fake));
    await render("/sign/documents/doc-supply/edit");
    await click(await until(() => button("Send"), "editor send"));
    const box = await until(() => dialog(), "dialog");
    await click(box.querySelector('input[value="email"]') as HTMLElement);
    await typeInto(input("Subject", box), "Supply agreement");
    await typeInto(input("Message", box) as unknown as HTMLTextAreaElement, "Thanks!");
    await click(button("Send", box) as HTMLElement);
    await until(() => byText("h2", "Sent for signature"), "sent");
    expect(calls(fake, "POST", /\/send$/)[0]?.body).toEqual({ distribution: "email", subject: "Supply agreement", message: "Thanks!" });
  });
});

describe("templates", () => {
  it("turns a public link off and on, and copies it", async () => {
    const host = await render("/sign/templates/tpl-nda");
    const toggle = await until(() => byLabel("Public link on"), "switch");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(await violations(host)).toEqual([]);
    await click(toggle);
    await until(() => byLabel("Public link on")?.getAttribute("aria-checked") === "false", "turned off");
    expect(calls(fake, "PATCH", /\/public-link$/)[0]?.body).toEqual({ enabled: false });
    await click(byLabel("Copy public link") as HTMLElement);
    expect(copied).toEqual(["https://sign.zero.example.com/d/pub-nda"]);
  });

  it("creates a public link for a signer, and uses a template", async () => {
    await render("/sign/templates/tpl-contractor");
    await click(await until(() => button("Create public link"), "create link"));
    await until(() => byLabel("Copy public link"), "link made");
    expect(calls(fake, "POST", /\/public-link$/)[0]?.body).toEqual({ recipient_id: "201" });

    await click(button("Use template") as HTMLElement);
    const box = await until(() => dialog(), "use dialog");
    await typeInto(input("Name", box), "Lin Wu");
    await typeInto(input("Email", box), "lin@example.org");
    await click(button("Create draft", box) as HTMLElement);
    await until(() => window.location.pathname.endsWith("/edit"), "editor of the new draft");
    expect(calls(fake, "POST", /\/use$/)[0]?.body).toMatchObject({ recipients: [{ id: "201", name: "Lin Wu", email: "lin@example.org" }], send: false });
  });

  it("renames a template and edits it on its real PDF pages", async () => {
    await render("/sign/templates/tpl-nda");
    await click(await until(() => button("Rename"), "rename"));
    const box = await until(() => dialog(), "rename dialog");
    await typeInto(input("Title", box), "NDA, mutual");
    await click(button("Rename", box) as HTMLElement);
    await until(() => byText("h1", "NDA, mutual"), "renamed");
    expect(calls(fake, "PATCH", /\/templates\/tpl-nda$/)[0]?.body).toEqual({ title: "NDA, mutual" });
    await click(button("Edit fields") as HTMLElement);
    await until(() => document.querySelectorAll("canvas").length === 2, "pdf pages");
    expect(calls(fake, "GET", /\/templates\/tpl-nda\/file$/)).toHaveLength(1);
    expect(fieldButton(/^Signature for Counterparty, page 2$/)).not.toBeNull();
  });

  it("lists templates", async () => {
    await render("/sign/templates");
    await until(() => byText("a", "Mutual NDA template"), "template row");
    expect(document.body.textContent).toContain("Contractor agreement");
  });

  it("says why a template is gone and where to go", async () => {
    await render("/sign/templates/tpl-missing");
    await until(() => byText(".ui-empty__title", "This template is gone"), "the empty state");
    expect(document.querySelector(".ui-empty__body")?.textContent).toContain("It was deleted");
    expect(byText("a", "Back to templates")).not.toBeNull();
  });
});

describe("field settings docked over the pages", () => {
  afterEach(unmount);

  it("start folded under the field's name, unfold, and Done puts them away", async () => {
    const field = { ...placeField("date", "r-1", 1, 50, 50), label: "" };
    const recipients = [{ key: "r-1", id: null, name: "Ada Example", email: "ada@example.com", role: "signer" as const }];
    const done = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(<Properties field={field} recipients={recipients} pageCount={2} onChange={() => undefined} onDelete={() => undefined} onDone={done} />),
    );
    const fold = button(/^Date field/, host) as HTMLElement;
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    const settings = document.getElementById(fold.getAttribute("aria-controls") ?? "") as HTMLElement;
    expect(settings.hidden).toBe(true);
    expect(byLabel("Delete field", host)).not.toBeNull();
    await click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(settings.hidden).toBe(false);
    await click(button("Done", host) as HTMLElement);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("stay open beside the pages, with no Done, where there is room", async () => {
    const field = placeField("date", "r-1", 1, 50, 50);
    const recipients = [{ key: "r-1", id: null, name: "Ada Example", email: "ada@example.com", role: "signer" as const }];
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(<Properties field={field} recipients={recipients} pageCount={2} onChange={() => undefined} onDelete={() => undefined} />));
    expect(host.querySelector("h2")?.textContent).toBe("Date field");
    expect(host.querySelector("[aria-expanded]")).toBeNull();
    expect(button("Done", host)).toBeNull();
    expect(button("Delete field", host)).not.toBeNull();
  });
});
