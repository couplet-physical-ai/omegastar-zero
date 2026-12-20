// @vitest-environment happy-dom

// Inside the shell, the layout is trimmed with the session's roles: it does not ask /api/me again.
// The inputs and the base go out together.
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { type Me, SessionProvider } from "../shell/session";
import { render, settle, unmount } from "../ui/form/testing";
import { ToastProvider } from "../ui";
import { emptyLayout } from "./layout";
import { setPlatformState, usePlatform } from "./nav";
import { loadActor, PlatformRoutes } from "./PlatformRoutes";

afterEach(async () => {
  await unmount();
  useTransport(webTransport);
  setPlatformState({ status: "idle", layout: emptyLayout(), plugins: [], error: null });
});

const encoder = new TextEncoder();
const answer = (status: number, body: unknown) => ({ status, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });

const ME: Me = { id: "m1", email: "m@example.org", name: "Member", roles: ["member"], permissions: [], photo_url: null };

/** A base with one no-code page that needs `x.orders:read`, and a nav entry to it. */
const BASE = {
  ...emptyLayout("1"),
  spaces: [{ id: "ops", title: "Ops", nav: [{ id: "orders-nav", label: "Orders", page: "orders" }] }],
  pages: { orders: { id: "orders", source: "config", sections: [{ id: "list", component: "os.table", props: { api: "orders" } }] } },
};

function Pages() {
  const platform = usePlatform();
  return <p data-testid="pages">{platform.status === "ready" ? Object.keys(platform.layout.pages).join(",") : platform.status}</p>;
}

describe("the platform layout inside the shell", () => {
  it("sends the inputs and the base together, trims with the session's roles and never asks /api/me", async () => {
    const asked: string[] = [];
    const held: (() => void)[] = [];
    useTransport({
      ...webTransport,
      request: (_method, url) => {
        asked.push(url);
        if (url === "/api/v1/platform/layout") {
          return new Promise((resolve) => held.push(() => resolve(answer(200, { revision: "r", base_version: "1", overlays: [], plugins: [] }))));
        }
        if (url === "/api/v1/platform/layout/base") return new Promise((resolve) => held.push(() => resolve(answer(200, BASE))));
        return Promise.resolve(answer(404, { error: { code: "not_found", message: "Not here" } }));
      },
      stream: () => () => undefined,
    });
    const host = await render(
      <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
        <Pages />
      </SessionProvider>,
    );
    await settle();
    expect(asked).toContain("/api/v1/platform/layout");
    expect(asked).toContain("/api/v1/platform/layout/base");
    expect(held).toHaveLength(2);
    for (const release of held) release();
    await settle();
    expect(asked).not.toContain("/api/me");
    // The member lacks x.orders:read, so the page is trimmed away as before.
    expect(host.querySelector('[data-testid="pages"]')?.textContent).toBe("");
  });
});

describe("the plugin SDK's actor inside the shell", () => {
  it("is the session's signed-in person, without asking /api/me", async () => {
    const asked: string[] = [];
    useTransport({
      ...webTransport,
      request: (_method, url) => {
        asked.push(url);
        return Promise.resolve(answer(404, { error: { code: "not_found", message: "Not here" } }));
      },
      stream: () => () => undefined,
    });
    await render(
      <ToastProvider>
        <SessionProvider me={{ ...ME, roles: ["admin"] }} onSignOut={() => Promise.resolve()}>
          <PlatformRoutes path="/p/anything" />
        </SessionProvider>
      </ToastProvider>,
    );
    await settle();
    expect(await loadActor()).toEqual({ personId: "m1", email: "m@example.org", name: "Member", roles: ["admin"], admin: true });
    expect(asked).not.toContain("/api/me");
  });
});
