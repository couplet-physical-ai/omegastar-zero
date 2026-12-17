// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { fakeApi, fieldError, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { Login } from "./Login";

const page = () => <Login providers={{ password: true, google: false }} googleUrl={null} native={false} onSignedIn={async () => undefined} />;
const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  useTransport(webTransport);
  document.body.innerHTML = "";
});

describe("signing in with a password", () => {
  it("keeps the email after a wrong password, shows why on the password and never stores the password", async () => {
    const calls = fakeApi(({ path }) =>
      path === "/api/auth/login"
        ? { status: 401, body: { error: { code: "invalid_credentials", message: "Invalid user credentials", hint: "Check the email and password." } } }
        : undefined,
    );
    let host = await render(page());
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "email"), "ben@example.com");
    await type(field(host, "password"), "vane-Kq7-tulip");
    await submit(field(host, "email"));

    expect(calls).toHaveLength(1);
    expect(fieldError(field(host, "password"))).toBe("Invalid user credentials. Check the email and password.");
    expect(field(host, "email").value).toBe("ben@example.com");
    expect(field(host, "password").value).toBe("vane-Kq7-tulip");
    expect(storedDrafts()).toContain("ben@example.com");
    expect(storedDrafts()).not.toContain("vane-Kq7-tulip");

    await unmount();
    host = await render(page());
    expect(field(host, "email").value).toBe("ben@example.com");
    expect(field(host, "password").value).toBe("");
  });

  it("asks for both fields before it sends anything", async () => {
    const calls = fakeApi(() => undefined);
    const host = await render(page());
    await type(field(host, "email"), "ben@example.com");
    await submit(field(host, "email"));
    expect(fieldError(field(host, "password"))).toBe("Password is required.");
    expect(calls).toHaveLength(0);
  });

  it("checks the new password on the page and never stores it", async () => {
    const calls = fakeApi(({ body }) => {
      const sent = body as { new_password?: string };
      if (!sent.new_password) return { status: 403, body: { error: { code: "password_change_required", message: "this password is temporary; choose a new one" } } };
      return { status: 400, body: { error: { code: "rejected", message: "the password was used before", fields: { new_password: "the password was used before" } } } };
    });
    const host = await render(page());
    await type(field(host, "email"), "ben@example.com");
    await type(field(host, "password"), "vane-Kq7-tulip");
    await submit(field(host, "email"));
    expect(host.textContent).toContain("Choose a new password");
    expect(unmarkedFields(host)).toEqual([]);

    await type(field(host, "newPassword"), "my own long password");
    await type(field(host, "confirmPassword"), "my own long passwort");
    await submit(field(host, "newPassword"));
    expect(fieldError(field(host, "confirmPassword"))).toBe("The passwords do not match.");
    expect(calls).toHaveLength(1);

    await type(field(host, "confirmPassword"), "my own long password");
    await submit(field(host, "newPassword"));
    expect(calls).toHaveLength(2);
    expect(fieldError(field(host, "newPassword"))).toBe("The password was used before.");
    expect(field(host, "confirmPassword").value).toBe("my own long password");
    expect(storedDrafts()).not.toContain("my own long password");
    expect(storedDrafts()).not.toContain("vane-Kq7-tulip");
  });
});
