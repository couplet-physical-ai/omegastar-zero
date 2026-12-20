// @vitest-environment happy-dom

// One window, one person. A member who signs in after an admin finds nothing of the admin's.
// The person changes in three ways. Someone signs in after a session that ended without a sign-out.
// Another tab signs someone else in, or the server answers for someone else.
// The desktop or iPhone app moves to another server.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App, freshWindow } from "./App";
import { useTransport } from "./api/client";
import { webTransport } from "./api/transport";
import { desktop, type Profile } from "./host";
import { RouterProvider } from "./shell/router";
import { PERSON_CHECK_MS, PERSON_KEY } from "./signout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encoder = new TextEncoder();
const answer = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: encoder.encode(JSON.stringify(body)),
});
const person = (id: string, name: string, roles: string[]) => ({
  id,
  email: `${id}@example.org`,
  name,
  roles,
  permissions: [] as string[],
  photo_url: null,
});
const ADA = person("p-ada", "Ada Lovelace", ["admin"]);
const BO = person("p-bo", "Bo Member", ["member"]);
const NOBODY = { status: 401, body: { error: { code: "unauthorized", message: "Sign in first", hint: "" } } };

let root: Root | null = null;
let me: { status: number; body: unknown } = { status: 200, body: ADA };
const asked: string[] = [];

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

type Special = (method: string, url: string) => { status: number; body: unknown } | undefined;

function serve(extra: Special = () => undefined) {
  useTransport({
    ...webTransport,
    request: async (method, url) => {
      asked.push(`${method} ${url}`);
      const special = extra(method, url);
      if (special) return answer(special.status, special.body);
      if (url === "/healthz") return answer(200, { ok: true, version: "0.3.0", mode: "ready" });
      if (url === "/api/me") return answer(me.status, me.body);
      if (url === "/api/auth/providers") return answer(200, { password: true, google: false, passkey: false });
      const people = { id: "people", name: "People", enabled: true };
      if (url.startsWith("/api/modules")) return answer(200, { items: [people] });
      return answer(404, { error: { code: "not_found", message: "Not here", hint: "" } });
    },
    stream: () => () => undefined,
  });
}

async function open(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <App />
      </RouterProvider>,
    ),
  );
  await wait(100);
  return host;
}

/** What the admin left in this browser: a draft, people they picked, plugin storage; and the device's theme. */
function adminLeftData() {
  localStorage.setItem(PERSON_KEY, ADA.id);
  sessionStorage.setItem("omz.draft.chat/compose", JSON.stringify({ v: { text: "for Ada only" } }));
  localStorage.setItem("omz.people.recent", JSON.stringify([{ id: "p-x", name: "X", email: "x@example.org" }]));
  localStorage.setItem("omz.plugin.acme.board.filter", JSON.stringify("mine"));
  localStorage.setItem("omz.theme", "dark");
}

function expectNothingOfAdas() {
  expect(sessionStorage.getItem("omz.draft.chat/compose")).toBeNull();
  expect(localStorage.getItem("omz.people.recent")).toBeNull();
  expect(localStorage.getItem("omz.plugin.acme.board.filter")).toBeNull();
  expect(localStorage.getItem("omz.theme")).toBe("dark");
}

async function type(field: Element | null, value: string) {
  const element = field as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(host: HTMLElement, text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`no button ${text}`);
  return found;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useTransport(webTransport);
  asked.length = 0;
  me = { status: 200, body: ADA };
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("a member signs in where an admin was", () => {
  it("after the admin's session ended without a sign-out: nothing of the admin's is left", async () => {
    adminLeftData();
    me = { status: 200, body: BO };
    serve();
    await open();
    expectNothingOfAdas();
    expect(localStorage.getItem(PERSON_KEY)).toBe(BO.id);
  });

  it("from the sign-in screen: the member's shell opens with none of the admin's data", async () => {
    adminLeftData();
    me = NOBODY;
    serve((method, url) => {
      if (method === "POST" && url === "/api/auth/login") {
        me = { status: 200, body: BO };
        return { status: 200, body: { session: null } };
      }
      return undefined;
    });
    const host = await open();
    // The sign-in screen holds nothing of anyone's; the admin's data is still on the device until someone signs in.
    expect(localStorage.getItem("omz.plugin.acme.board.filter")).not.toBeNull();
    await type(host.querySelector("input[autocomplete=username]"), BO.email);
    await type(host.querySelector("input[autocomplete=current-password]"), "secret");
    await act(async () => button(host, "Sign in").click());
    await wait(100);
    expect(asked).toContain("POST /api/auth/login");
    expectNothingOfAdas();
    expect(localStorage.getItem(PERSON_KEY)).toBe(BO.id);
    expect(host.textContent).toContain("BM");
  });

  it("the same person signing in again keeps what they left", async () => {
    adminLeftData();
    serve();
    await open();
    expect(localStorage.getItem("omz.plugin.acme.board.filter")).toBe(JSON.stringify("mine"));
    expect(sessionStorage.getItem("omz.draft.chat/compose")).not.toBeNull();
  });
});

describe("the person changes under an open window", () => {
  it("another tab signs someone else in: this window starts over", async () => {
    const start = vi.spyOn(freshWindow, "start").mockImplementation(() => undefined);
    serve();
    await open();
    expect(localStorage.getItem(PERSON_KEY)).toBe(ADA.id);
    const signedInElsewhere = new StorageEvent("storage", { key: PERSON_KEY, oldValue: ADA.id, newValue: BO.id });
    act(() => window.dispatchEvent(signedInElsewhere));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("another tab signs out: this window starts over", async () => {
    const start = vi.spyOn(freshWindow, "start").mockImplementation(() => undefined);
    serve();
    await open();
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: PERSON_KEY, oldValue: ADA.id, newValue: null })));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("the app comes back to the front and the server answers for someone else: the window starts over", async () => {
    const start = vi.spyOn(freshWindow, "start").mockImplementation(() => undefined);
    serve();
    await open();
    me = { status: 200, body: BO };
    act(() => window.dispatchEvent(new Event("focus")));
    await wait(50);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("the app comes back to the front and nobody is signed in any more: the window starts over", async () => {
    const start = vi.spyOn(freshWindow, "start").mockImplementation(() => undefined);
    serve();
    await open();
    me = NOBODY;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await wait(50);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("the same person or an unreachable server leaves the window be; focus asks at most every 10 s", async () => {
    const start = vi.spyOn(freshWindow, "start").mockImplementation(() => undefined);
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    serve();
    await open();
    const before = asked.filter((line) => line === "GET /api/me").length;
    act(() => window.dispatchEvent(new Event("focus")));
    await wait(30);
    act(() => window.dispatchEvent(new Event("focus")));
    await wait(30);
    expect(asked.filter((line) => line === "GET /api/me").length).toBe(before + 1);
    clock += PERSON_CHECK_MS;
    me = { status: 503, body: { error: { code: "unavailable", message: "Down", hint: "" } } };
    act(() => window.dispatchEvent(new Event("focus")));
    await wait(30);
    expect(asked.filter((line) => line === "GET /api/me").length).toBe(before + 2);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("another server in the desktop and iPhone apps", () => {
  it("connecting to another server from the sign-in screen starts the window over", async () => {
    const start = vi.spyOn(freshWindow, "start").mockImplementation(() => undefined);
    const first = { url: "https://a.example:7443", fingerprint: null, setup_token: null, api_key: null, session: null };
    let profile: Profile | null = first;
    vi.spyOn(desktop, "isDesktop").mockReturnValue(true);
    vi.spyOn(desktop, "loadProfile").mockImplementation(async () => profile);
    const saved = vi.spyOn(desktop, "saveProfile").mockImplementation(async (next) => {
      profile = next;
    });
    vi.spyOn(desktop, "probe").mockResolvedValue({ ok: true, version: "0.3.0", mode: "ready" });
    me = NOBODY;
    serve();
    const host = await open();
    await act(async () => button(host, "Use another server").click());
    await act(async () => button(host, "Connect to a running server").click());
    await type(host.querySelector("input[name=address]"), "https://b.example:7443");
    await act(async () => button(host, "Connect").click());
    await wait(100);
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ url: "https://b.example:7443", session: null }));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("the person of the new server finds none of the last server's person's data", async () => {
    adminLeftData();
    vi.spyOn(desktop, "isDesktop").mockReturnValue(true);
    vi.spyOn(desktop, "loadProfile").mockResolvedValue({
      url: "https://b.example:7443",
      fingerprint: null,
      setup_token: null,
      api_key: null,
      session: "s-b",
    });
    me = { status: 200, body: BO };
    serve();
    await open();
    expectNothingOfAdas();
    expect(localStorage.getItem(PERSON_KEY)).toBe(BO.id);
  });
});
