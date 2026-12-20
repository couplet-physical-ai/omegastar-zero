// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { type Me, SessionProvider } from "../../shell/session";
import { fakeApi, render, settle, unmount } from "../../ui/form/testing";
import Passwords from "./index";

const MEMBER: Me = { id: "m1", email: "m@example.org", name: "Member", roles: ["member"], permissions: [], photo_url: null };
const ADMIN: Me = { ...MEMBER, roles: ["admin"] };

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

async function page(me: Me) {
  fakeApi(({ path }) =>
    path === "/api/v1/passwords/status"
      ? { status: 503, body: { error: { code: "vault_not_configured", message: "the password vault is not configured" } } }
      : path === "/api/modules"
        ? { status: 200, body: { items: [] } }
        : undefined,
  );
  const host = await render(
    <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
      <Passwords />
    </SessionProvider>,
  );
  await settle();
  return host;
}

describe("a vault that is not installed yet", () => {
  it("shows the shared not-installed page: admins learn where it installs, members who to ask", async () => {
    const admin = await page(ADMIN);
    expect(admin.querySelector(".ui-page-header__title")?.textContent).toBe("Passwords");
    expect(admin.querySelector(".ui-state h2")?.textContent).toBe("Passwords is not installed yet");
    expect(admin.textContent).toContain("Finish the setup to turn it on.");
    expect(admin.textContent).not.toContain("Ask an admin");
    await unmount();
    document.body.innerHTML = "";

    const member = await page(MEMBER);
    expect(member.querySelector(".ui-state h2")?.textContent).toBe("Passwords is not installed yet");
    expect(member.textContent).toContain("Ask an admin to install it.");
    expect(member.textContent).not.toContain("Finish the setup");
  });
});
