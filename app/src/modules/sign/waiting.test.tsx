// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../api/client";
import { type Transport, webTransport } from "../../api/transport";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { createFakeSign, type FakeSign } from "./fake";
import SignPage from "./index";
import type { WaitingDocument } from "./types";

vi.mock("./pdf", () => ({ openPdf: async () => ({ pageCount: 1, page: async () => ({ width: 612, height: 792, render: async () => undefined }), destroy: () => undefined }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const answer = (status: number, data: unknown) => ({ status, contentType: "application/json", body: encode(data) });

const NDA: WaitingDocument = {
  document_id: "41",
  title: "Mutual NDA with Northwind",
  sender: { person_id: "p-9", name: "Alice Admin", email: "alice@example.com" },
  recipient_id: "77",
  role: "signer",
  status: "sent",
  url: "https://sign.zero.example.com/sign/tok-member",
  sent_at: "2026-12-19T10:00:00Z",
};

let fake: FakeSign;
let waiting: WaitingDocument[] = [];
let root: Root | null = null;

function transport(): Transport {
  return {
    ...webTransport,
    request: async (method, path, headers, body) => {
      const url = new URL(path, "http://app.test");
      if (url.pathname === "/api/modules") return answer(200, { items: [{ id: "sign", name: "Sign", enabled: true, kind: "built_in" }] });
      if (url.pathname === "/api/v1/sign/waiting") return answer(200, { items: waiting });
      if (url.pathname.startsWith("/api/v1/sign")) return fake.request(method, path, headers, body);
      return answer(404, { error: { code: "not_found", message: "Not found" } });
    },
    stream: () => () => undefined,
  };
}

const ADMIN = { id: "p-1", email: "alice@example.com", name: "Alice Test", roles: ["admin"], permissions: [] as string[], photo_url: null };
const MEMBER = { ...ADMIN, id: "p-2", email: "seed.member@example.com", name: "Sam Member", roles: ["member"], permissions: ["sign:read", "sign:write"] };

async function render(path: string, me = MEMBER): Promise<void> {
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

const tab = (text: RegExp) => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find((el) => text.test(el.textContent ?? "")) ?? null;

beforeEach(() => {
  fake = createFakeSign();
  waiting = [];
  useTransport(transport());
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("Waiting for you", () => {
  it("lists a member's pending document with a link to their own signing page", async () => {
    fake.info.can = { read: true, write: true, admin: false };
    waiting = [NDA];
    await render("/sign/waiting");
    const link = await until(() => [...document.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent === NDA.title), "the waiting row");
    expect(link.getAttribute("href")).toBe(NDA.url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(document.querySelector("table[aria-label='Waiting for you']")?.textContent).toContain("Alice Admin");
    expect(tab(/Waiting for you/)?.textContent).toContain("1");
    expect(tab(/Waiting for you/)?.getAttribute("aria-selected")).toBe("true");
  });

  it("tells a member with nothing to sign what shows up here", async () => {
    fake.info.can = { read: true, write: true, admin: false };
    await render("/sign/waiting");
    await until(() => document.querySelector(".ui-empty__title")?.textContent === "Nothing waiting for you", "the empty state");
    expect(tab(/Waiting for you/)).not.toBeNull();
  });

  it("adds no tab for an admin with nothing waiting, and shows one when something is", async () => {
    await render("/sign", ADMIN);
    await until(() => tab(/^Documents/), "the documents tab");
    await wait(50);
    expect(tab(/Waiting for you/)).toBeNull();
    act(() => root?.unmount());
    document.body.innerHTML = "";

    waiting = [NDA];
    await render("/sign", ADMIN);
    await until(() => tab(/Waiting for you/), "the waiting tab");
  });
});
