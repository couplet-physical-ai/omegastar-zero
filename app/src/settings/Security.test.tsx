// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Me, SessionProvider } from "../shell/session";
import { button, click, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { Security } from "./Security";

const ME: Me = { id: "me", email: "lin@example.org", name: "Lin", roles: ["member"], permissions: [], photo_url: null };
const SECURITY = { password: true, password_temporary: false, passkeys: [{ id: "pk1", label: "Laptop" }], passkeys_available: true, linked: [] };

const page = () => (
  <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
    <Security />
  </SessionProvider>
);

const input = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`);

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Change password", () => {
  it("shows a wrong current password on its field, keeps what was typed and never stores a password", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (path === "/api/me/security") return { status: 200, body: SECURITY };
      if (method === "POST" && path === "/api/me/password") {
        attempt += 1;
        if (attempt === 1) return { status: 403, body: { error: { code: "wrong_password", message: "the current password is not right", hint: "" } } };
        return { status: 204 };
      }
      return undefined;
    });
    await render(page());
    await click(button(document.body, "Change password"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement).toBe(input("currentPassword"));
    await type(input("currentPassword"), "old-Passw0rd");
    await type(input("newPassword"), "n3w-Horse-Battery");
    await type(input("confirmPassword"), "n3w-Horse-Battery");
    await submit(input("newPassword"));

    expect(fieldError(input("currentPassword"))).toBe("The current password is not right.");
    expect(input("currentPassword")?.value).toBe("old-Passw0rd");
    expect(input("newPassword")?.value).toBe("n3w-Horse-Battery");
    const stored = JSON.stringify({ ...sessionStorage });
    expect(stored).not.toContain("old-Passw0rd");
    expect(stored).not.toContain("n3w-Horse-Battery");
    expect(storedDrafts()).not.toContain("Passw0rd");

    await type(input("currentPassword"), "right-Passw0rd");
    await submit(input("newPassword"));
    expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
      { current: "old-Passw0rd", new: "n3w-Horse-Battery" },
      { current: "right-Passw0rd", new: "n3w-Horse-Battery" },
    ]);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("Passw0rd");
  });

  it("puts a password the policy refuses on the new password", async () => {
    fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (path === "/api/me/security") return { status: 200, body: SECURITY };
      if (method === "POST" && path === "/api/me/password") return invalid("rejected", "the password was used before", { new: "the password was used before" });
      return undefined;
    });
    await render(page());
    await click(button(document.body, "Change password"));
    await type(input("currentPassword"), "old-Passw0rd");
    await type(input("newPassword"), "n3w-Horse-Battery");
    await type(input("confirmPassword"), "n3w-Horse-Battery");
    await submit(input("newPassword"));
    expect(fieldError(input("newPassword"))).toBe("The password was used before.");
    expect(fieldError(input("currentPassword"))).toBeNull();
  });

  it("checks length and the confirmation before it sends anything", async () => {
    const calls = fakeApi(({ path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (path === "/api/me/security") return { status: 200, body: SECURITY };
      return undefined;
    });
    await render(page());
    await click(button(document.body, "Change password"));
    await type(input("newPassword"), "short");
    await type(input("confirmPassword"), "shorter");
    await submit(input("newPassword"));
    expect(fieldError(input("currentPassword"))).toBe("Current password is required.");
    expect(fieldError(input("newPassword"))).toBe("Use at least 8 characters.");
    expect(fieldError(input("confirmPassword"))).toBe("The two passwords do not match.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("short");
  });
});

describe("Rename passkey", () => {
  it("keeps the new name when the server refuses it and shows why on the field", async () => {
    fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (path === "/api/me/security") return { status: 200, body: SECURITY };
      if (method === "PATCH" && path === "/api/me/passkeys/pk1") return invalid("invalid_label", "a passkey name has 1 to 100 characters", { label: "a passkey name has 1 to 100 characters" });
      return undefined;
    });
    await render(page());
    await click(button(document.body, "Rename"));
    expect(unmarkedFields(document.body)).toEqual([]);
    await type(input("label"), "Work phone");
    await submit(input("label"));
    expect(fieldError(input("label"))).toBe("A passkey name has 1 to 100 characters.");
    expect(input("label")?.value).toBe("Work phone");
    expect(storedDrafts()).toContain("Work phone");
  });
});
