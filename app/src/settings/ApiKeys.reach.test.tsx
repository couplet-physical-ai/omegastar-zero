// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Me, SessionProvider } from "../shell/session";
import { ToastProvider } from "../ui";
import { button, type Call, click, fakeApi, render, settle, unmount } from "../ui/form/testing";
import { type ApiKey, ApiKeys, reachHint } from "./ApiKeys";

const ME: Me = { id: "me", email: "ada@example.com", name: "Ada Example", roles: ["member"], permissions: ["drive:read", "people:read"], photo_url: null };
const TOKEN = "omz_k_n3w_agent_token";

const page = () => (
  <ToastProvider>
    <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
      <ApiKeys />
    </SessionProvider>
  </ToastProvider>
);

let keys: ApiKey[];

/** The server's key list: one key made before Drive, Expenses and CRM, one that follows its owner. */
function server(): Call[] {
  return fakeApi(({ method, path, body }) => {
    if (path === "/api/modules") return { status: 200, body: { items: [] } };
    if (method === "GET" && path === "/api/keys") return { status: 200, body: { items: keys } };
    if (method === "POST" && path === "/api/keys") {
      const name = (body as { name: string }).name;
      keys.push({ id: "k3", name, scopes: ["member", "people:read", "drive:read"], follows_owner: true, cannot_reach: [] });
      return { status: 201, body: { id: "k3", token: TOKEN, name, scopes: ["member", "people:read", "drive:read"] } };
    }
    if (method === "DELETE" && path.startsWith("/api/keys/")) {
      keys = keys.filter((key) => key.id !== decodeURIComponent(path.slice("/api/keys/".length)));
      return { status: 204 };
    }
    return undefined;
  });
}

const rowOf = (name: string) =>
  [...document.querySelectorAll<HTMLTableRowElement>("tbody tr")].find((row) => row.querySelector(".strong")?.textContent === name) ?? null;
const hints = () => [...document.querySelectorAll(".settings__key-hint > span")].map((line) => line.textContent);
const prompt = () => document.querySelector<HTMLElement>(".connect-agent__prompt");
const dialog = (title: string) =>
  [...document.querySelectorAll<HTMLDialogElement>("dialog")].find((one) => one.querySelector(".ui-dialog__title")?.textContent === title) ?? null;

beforeEach(() => {
  sessionStorage.clear();
  keys = [
    { id: "k1", name: "laptop", scopes: ["member", "people:read"], created_at: "2026-06-01T10:00:00Z", follows_owner: false, cannot_reach: ["CRM", "Drive", "Expenses"] },
    { id: "k2", name: "agent", scopes: ["member", "people:read", "drive:read"], created_at: "2026-12-01T10:00:00Z", follows_owner: true, cannot_reach: [] },
  ];
});

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("reachHint", () => {
  it("names the modules in plain English, one or many", () => {
    expect(reachHint([])).toBeNull();
    expect(reachHint(undefined)).toBeNull();
    expect(reachHint(["Drive"])).toBe("Made before Drive was added: this key cannot reach it.");
    expect(reachHint(["CRM", "Drive"])).toBe("Made before CRM and Drive were added: this key cannot reach them.");
    expect(reachHint(["CRM", "Drive", "Expenses"])).toBe("Made before CRM, Drive and Expenses were added: this key cannot reach them.");
  });
});

describe("My API keys: a key made before some modules", () => {
  it("shows the line and Reconnect under that key only", async () => {
    server();
    await render(page());
    await settle();
    expect(hints()).toEqual(["Made before CRM, Drive and Expenses were added: this key cannot reach them."]);
    expect(rowOf("laptop")?.querySelector(".settings__key-hint")).not.toBeNull();
    expect(button(rowOf("laptop") ?? document, "Reconnect")?.getAttribute("aria-label")).toBe("Reconnect laptop");
    expect(rowOf("agent")?.querySelector(".settings__key-hint")).toBeNull();
    expect(button(rowOf("agent") ?? document, "Reconnect")).toBeNull();
  });

  it("shows nothing for a server that does not list what a key cannot reach", async () => {
    keys = keys.map(({ follows_owner: _follows, cannot_reach: _missing, ...key }) => key);
    server();
    await render(page());
    await settle();
    expect(rowOf("laptop")).not.toBeNull();
    expect(hints()).toEqual([]);
  });

  it("Reconnect makes one key the Connect an agent way, shows its prompt and offers to revoke the old key, never by itself", async () => {
    const calls = server();
    await render(page());
    await settle();
    await click(button(rowOf("laptop") ?? document, "Reconnect"));
    await settle();
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.body)).toEqual([{ name: expect.stringMatching(/^Coding agent \(.+\)$/) }]);
    expect(prompt()?.textContent).toContain(`API key: ${TOKEN}`);
    expect(dialog("New key and prompt")).not.toBeNull();
    // The list shows the new key, which follows its owner; the old key stays until the person revokes it.
    expect(rowOf(keys[2]?.name ?? "")).not.toBeNull();
    expect(rowOf("laptop")).not.toBeNull();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    const reconnected = dialog("New key and prompt");
    expect(reconnected?.textContent).toContain("An agent may still be using “laptop”.");

    await click(button(reconnected ?? document, "Revoke the old key"));
    await settle();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    const confirm = dialog("Revoke this key?");
    expect(confirm?.textContent).toContain("Anything using “laptop” stops working right away.");
    await click(button(confirm ?? document, "Revoke"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/keys/k1"]);
    expect(rowOf("laptop")).toBeNull();
    expect(button(dialog("New key and prompt") ?? document, "Revoke the old key")).toBeNull();
    expect(dialog("New key and prompt")?.textContent).toContain("Revoked “laptop”.");

    await click(button(dialog("New key and prompt") ?? document, "Done"));
    expect(prompt()).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("keeps the old key when the person only takes the new prompt", async () => {
    const calls = server();
    await render(page());
    await settle();
    await click(button(rowOf("laptop") ?? document, "Reconnect"));
    await settle();
    await click(button(dialog("New key and prompt") ?? document, "Done"));
    await settle();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(rowOf("laptop")).not.toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
  });
});
