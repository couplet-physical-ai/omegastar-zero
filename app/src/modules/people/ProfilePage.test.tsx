// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SessionProvider, type Me } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { button, click, render, settle, submit, unmount } from "../../ui/form/testing";
import { NavigationProvider } from "./components";
import { fakePeopleApi, PHOTOS } from "./photo-testing";
import { ProfilePage } from "./ProfilePage";

const ADMIN: Me = { id: "p0", email: "ada@example.org", name: "Ada", roles: ["admin"], permissions: ["people:read", "people:write", "people:admin"], photo_url: null };

const person = (id: string, name: string) => ({ id, name, email: `${id}@example.org`, team_ids: [], secondary_emails: [], active: true, invite: null, timezone: "" });

function page(id: string) {
  return (
    <SessionProvider me={ADMIN} onSignOut={() => Promise.resolve()}>
      <ToastProvider>
        <NavigationProvider navigate={() => undefined}>
          <ProfilePage id={id} />
        </NavigationProvider>
      </ToastProvider>
    </SessionProvider>
  );
}

beforeEach(() => {
  PHOTOS.clear();
  fakePeopleApi(({ method, path }) => {
    if (path === "/api/modules") return { status: 200, body: { items: [] } };
    if (method === "GET" && path === "/api/v1/people/p1") return { status: 200, body: person("p1", "Lin Wu") };
    if (method === "GET" && path === "/api/v1/people/p2") return { status: 200, body: person("p2", "Bo Chen") };
    if (method === "GET" && /^\/api\/v1\/people\/p\d\/reports$/.test(path)) return { status: 200, body: { items: [] } };
    if (method === "GET" && (path === "/api/v1/people/teams" || path === "/api/v1/people/departments")) return { status: 200, body: { items: [] } };
    if (method === "DELETE" && path === "/api/v1/people/p1/photo") {
      PHOTOS.delete("p1");
      return { status: 204 };
    }
    return undefined;
  });
});
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("a profile", () => {
  it("offers to remove the photo only when there is one", async () => {
    PHOTOS.add("p1");
    let host = await render(page("p1"));
    await settle();
    expect(button(host, "Remove photo")).not.toBeNull();
    await unmount();

    host = await render(page("p2"));
    await settle();
    expect(host.textContent).toContain("Bo Chen");
    expect(button(host, "Remove photo")).toBeNull();
  });

  it("stops offering it once the photo is removed", async () => {
    PHOTOS.add("p1");
    const host = await render(page("p1"));
    await settle();
    await click(button(host, "Remove photo"));
    await submit(button(document.querySelector("dialog[open]") as HTMLElement, "Remove photo"));
    await settle();
    expect(button(host, "Remove photo")).toBeNull();
  });
});
