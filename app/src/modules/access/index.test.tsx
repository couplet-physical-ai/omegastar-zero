// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { webTransport } from "../../api/transport";
import { type Me, SessionProvider } from "../../shell/session";
import { fakeApi, render, settle, unmount } from "../../ui/form/testing";
import AccessPage from "./index";

afterEach(async () => {
  await unmount();
  useTransport(webTransport);
  document.body.innerHTML = "";
});

const person = (permissions: string[]): Me => ({ id: "m1", email: "m@example.org", name: "Member", roles: ["member"], permissions, photo_url: null });

const inSession = (me: Me) => (
  <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
    <AccessPage />
  </SessionProvider>
);

describe("Access without the permission to see it", () => {
  it("shows the shared no-access page under the Access header, and reads nothing else", async () => {
    const calls = fakeApi(() => undefined);
    const host = await render(inSession(person([])));
    await settle();
    expect(host.querySelector(".ui-page-header__title")?.textContent).toBe("Access");
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("You have no access to roles and people yet");
    expect(host.textContent).toContain("Ask an admin to give you permission to see roles and people in Access.");
    expect(host.textContent).not.toContain("Access is unavailable");
    // Only the session's own module list; the page asks nothing.
    expect(calls.map((call) => call.path)).toEqual(["/api/modules"]);
  });
});

describe("Access for someone who may read it", () => {
  it("asks for the permissions and the roles at once, without asking who is signed in", async () => {
    const asked: string[] = [];
    const held: (() => void)[] = [];
    const encoder = new TextEncoder();
    const ok = (body: unknown) => ({ status: 200, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });
    useTransport({
      ...webTransport,
      request: (_method, path) => {
        asked.push(path);
        return new Promise((resolve) => held.push(() => resolve(ok({ items: [] }))));
      },
    });
    const host = await render(inSession(person(["access:read"])));
    await settle();
    expect(asked).toContain("/api/v1/access/permissions");
    expect(asked).toContain("/api/v1/access/roles");
    expect(asked).not.toContain("/api/me");
    expect(host.querySelector(".ui-spinner")).not.toBeNull();
    for (const release of held) release();
    await settle();
    expect(host.querySelector(".ui-spinner")).toBeNull();
    expect(host.querySelector('[aria-label="Access sections"]')).not.toBeNull();
  });
});
