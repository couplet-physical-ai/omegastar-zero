// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RouterProvider } from "../shell/router";
import { type Me, SessionProvider } from "../shell/session";
import { Shell } from "../shell/Shell";
import { ToastProvider } from "../ui";
import { button, type Call, click, fakeApi, render, settle, unmount } from "../ui/form/testing";
import { agentKeyName } from "./agentPrompt";
import Settings from "./Settings";

const ME: Me = { id: "me", email: "lin@example.org", name: "Lin", roles: ["member"], permissions: ["people:read"], photo_url: null };
const TOKEN = "omz_k_s3cr3t_agent_token";

const page = (node = <Settings />) => (
  <RouterProvider>
    <ToastProvider>
      <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
        {node}
      </SessionProvider>
    </ToastProvider>
  </RouterProvider>
);

let copied: string[];
let keys: { id: string; name: string; scopes: string[] }[];

/** The server: keys made with POST /api/keys show in GET /api/keys, as on a real one. */
function server(refuse = false): Call[] {
  return fakeApi(({ method, path, body }) => {
    if (path === "/api/modules") return { status: 200, body: { items: [] } };
    if (method === "GET" && path === "/api/keys") return { status: 200, body: { items: keys } };
    if (method === "POST" && path === "/api/keys") {
      if (refuse) return { status: 403, body: { error: { code: "forbidden", message: "no", hint: "" } } };
      const name = (body as { name: string }).name;
      keys.push({ id: `k${keys.length + 1}`, name, scopes: ME.roles });
      return { status: 201, body: { id: `k${keys.length}`, token: TOKEN, name, scopes: ME.roles } };
    }
    return undefined;
  });
}

const prompt = () => document.querySelector<HTMLElement>(".connect-agent__prompt");
const posts = (calls: Call[]) => calls.filter((call) => call.method === "POST" && call.path === "/api/keys");

beforeEach(() => {
  copied = [];
  keys = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
  window.history.replaceState(null, "", "/settings/agent");
  sessionStorage.clear();
});

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("Connect an agent", () => {
  it("is a Settings tab next to My API keys", async () => {
    server();
    await render(page());
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    expect(tabs.slice(0, 2)).toEqual(["My API keys", "Connect an agent"]);
    expect(button(document.body, "Create key and prompt")).not.toBeNull();
  });

  it("makes exactly one key named for the agent with one click, even a double one", async () => {
    const calls = server();
    await render(page());
    const create = button(document.body, "Create key and prompt");
    await click(create);
    await click(create);
    await settle();
    expect(posts(calls).map((call) => call.body)).toEqual([{ name: expect.stringMatching(/^Coding agent \(.+\)$/) }]);
    expect(keys).toHaveLength(1);
    // The server gives the key the person's own roles: the tab sends no scopes.
    expect(Object.keys(posts(calls)[0]?.body as object)).toEqual(["name"]);
  });

  it("shows the prompt with the key once, names the server, MCP, the CLI and the secrecy rule, and copies it", async () => {
    server();
    await render(page());
    await click(button(document.body, "Create key and prompt"));
    await settle();
    const text = prompt()?.textContent ?? "";
    const origin = window.location.origin;
    expect(text).toContain(`Server: ${origin}`);
    expect(text).toContain(`API key: ${TOKEN}`);
    expect(text).toContain(`${origin}/mcp`);
    expect(text).toContain("npm install -g ");
    expect(text).toContain(`omzero login ${origin} --api-key ${TOKEN}`);
    expect(text).toContain("Keep the key secret.");
    expect(text).toContain(`where it is named "${keys[0]?.name}"`);
    expect(document.body.textContent).toContain(`You can revoke “${keys[0]?.name}” in My API keys.`);

    await click(button(document.body, "Copy prompt"));
    await settle();
    expect(copied).toEqual([text]);
    expect(button(document.body, "Copied")).not.toBeNull();

    await click(button(document.body, "Done"));
    expect(prompt()).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain(TOKEN);
  });

  it("drops the prompt when the person leaves the tab", async () => {
    server();
    await render(page());
    await click(button(document.body, "Create key and prompt"));
    await settle();
    expect(document.body.textContent).toContain(TOKEN);
    await click([...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === "My API keys") ?? null);
    await settle();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(document.body.textContent).toContain(keys[0]?.name);
    await click([...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === "Connect an agent") ?? null);
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(button(document.body, "Create key and prompt")).not.toBeNull();
  });

  it("writes nothing to the console, so the key reaches no log", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    server();
    await render(page());
    await click(button(document.body, "Create key and prompt"));
    await settle();
    await click(button(document.body, "Copy prompt"));
    await settle();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("says so and shows no prompt when the server refuses", async () => {
    server(true);
    await render(page());
    await click(button(document.body, "Create key and prompt"));
    await settle();
    expect(prompt()).toBeNull();
    expect(document.body.textContent).toContain("Could not create the key");
    expect(button(document.body, "Create key and prompt")?.disabled).toBe(false);
  });

  it("is one step away from anywhere in the account menu", async () => {
    server();
    window.history.replaceState(null, "", "/settings/keys");
    await render(page(<Shell />));
    await settle(50);
    await click(document.querySelector(".topbar__user"));
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === "Connect an agent");
    await click(item ?? null);
    await settle(50);
    expect(window.location.pathname).toBe("/settings/agent");
    expect(button(document.body, "Create key and prompt")).not.toBeNull();
  });
});

describe("agentKeyName", () => {
  it("fits the server's limit on key names", () => {
    expect([...agentKeyName(new Date())].length).toBeLessThanOrEqual(100);
  });
});
