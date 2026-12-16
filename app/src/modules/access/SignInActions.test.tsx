// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, click, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { SignInActions } from "./SignInActions";

const USER = { id: "u1", name: "Lin Wu", email: "lin@example.org", enabled: true };

const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Reset a password", () => {
  it("checks a typed password on the page, never stores it, and keeps the form when the server refuses it", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/access/users/u1/password") {
        attempt += 1;
        if (attempt === 1) return invalid("invalid_password", "the new password is empty", { password: "the new password is empty" });
        return { status: 200, body: { password: null, temporary: false } };
      }
      return undefined;
    });
    const host = await render(<SignInActions user={USER} />);
    await click(button(host, "Reset password"));
    await click(field("custom"));
    await click(field("temporary"));
    await type(field("password"), "short");
    await submit(field("password"));
    expect(fieldError(field("password"))).toBe("The new password needs at least 8 characters.");
    expect(calls).toHaveLength(0);

    await type(field("password"), "correct horse battery");
    await submit(field("password"));
    expect(fieldError(field("password"))).toBe("The new password is empty.");
    expect(field("password").value).toBe("correct horse battery");
    expect(field("custom").checked).toBe(true);
    expect(field("temporary").checked).toBe(false);
    expect(storedDrafts()).not.toContain("correct horse");
    expect(storedDrafts()).not.toContain("short");

    await submit(field("password"));
    expect(calls.map((call) => call.body)).toEqual([
      { password: "correct horse battery", temporary: false },
      { password: "correct horse battery", temporary: false },
    ]);
    expect(document.body.textContent).toContain("The password you typed is set.");
    expect(storedDrafts()).toBe("");
  });

  it("makes the password Required once Type it myself is checked, and asks for it before sending", async () => {
    const calls = fakeApi(() => undefined);
    const host = await render(<SignInActions user={USER} />);
    await click(button(host, "Reset password"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(field("password")).toBeNull();
    await click(field("custom"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(field("password").getAttribute("aria-required")).toBe("true");
    expect(document.querySelector(`label[for="${field("password").id}"]`)?.textContent).toBe("New passwordRequired");
    await submit(field("custom"));
    expect(fieldError(field("password"))).toBe("Type the new password, or uncheck “Type the new password myself” to have the server make one.");
    expect(calls).toHaveLength(0);

    await click(field("custom"));
    await submit(field("custom"));
    expect(calls).toHaveLength(1);
  });
});
