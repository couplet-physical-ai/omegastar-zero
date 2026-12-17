// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Me, SessionProvider } from "../shell/session";
import { button, click, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { ApiKeys } from "./ApiKeys";

const ME: Me = { id: "me", email: "lin@example.org", name: "Lin", roles: ["member"], permissions: ["docs:write", "people:read"], photo_url: null };

const page = () => (
  <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
    <ApiKeys />
  </SessionProvider>
);

const name = () => document.querySelector<HTMLInputElement>('input[name="name"]');
const scope = (value: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${value}"]`);

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("New API key", () => {
  it("keeps the name and scopes when the server refuses, shows why on the name, and never stores the key", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/modules" || (method === "GET" && path === "/api/keys")) return { status: 200, body: { items: [] } };
      if (method === "POST" && path === "/api/keys") {
        attempt += 1;
        if (attempt === 1) return invalid("invalid_name", "a key name has 1 to 100 characters", { name: "a key name has 1 to 100 characters" });
        return { status: 201, body: { id: "k1", token: "omz_key_s3cr3t_value", name: "laptop CLI", scopes: ["member", "people:read"] } };
      }
      return undefined;
    });
    await render(page());
    await click(button(document.body, "New key"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement).toBe(name());
    await type(name(), "laptop CLI");
    await click(scope("docs:write"));
    await submit(name());

    expect(fieldError(name())).toBe("A key name has 1 to 100 characters.");
    expect(name()?.value).toBe("laptop CLI");
    expect(scope("docs:write")?.checked).toBe(false);
    expect(scope("people:read")?.checked).toBe(true);
    expect(storedDrafts()).toContain("laptop CLI");

    await submit(name());
    const sent = calls.filter((call) => call.method === "POST").map((call) => call.body);
    expect(sent).toEqual([
      { name: "laptop CLI", scopes: ["member", "people:read"] },
      { name: "laptop CLI", scopes: ["member", "people:read"] },
    ]);
    expect(document.body.textContent).toContain("Key created");
    expect(storedDrafts()).toBe("");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("omz_key_s3cr3t_value");
  });

  it("asks for a name and a scope before it sends anything", async () => {
    const calls = fakeApi(({ path }) => (path === "/api/modules" || path === "/api/keys" ? { status: 200, body: { items: [] } } : undefined));
    await render(page());
    await click(button(document.body, "New key"));
    for (const value of ["member", "docs:write", "people:read"]) await click(scope(value));
    await submit(name());
    expect(fieldError(name())).toBe("Name is required.");
    expect(fieldError(scope("member"))).toBe("Choose at least one scope.");
    expect(document.querySelector("fieldset.settings__scopes > legend")?.textContent).toBe("ScopesRequired");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("puts a refused scope list on the scopes", async () => {
    fakeApi(({ method, path }) => {
      if (path === "/api/modules" || (method === "GET" && path === "/api/keys")) return { status: 200, body: { items: [] } };
      if (method === "POST" && path === "/api/keys") return invalid("invalid_scopes", "you do not hold docs:write", { scopes: "you do not hold docs:write" });
      return undefined;
    });
    await render(page());
    await click(button(document.body, "New key"));
    await type(name(), "laptop CLI");
    await submit(name());
    expect(fieldError(scope("member"))).toBe("You do not hold docs:write.");
    expect(fieldError(name())).toBeNull();
  });

  it("gives the typed name back when the dialog opens again", async () => {
    fakeApi(({ path }) => (path === "/api/modules" || path === "/api/keys" ? { status: 200, body: { items: [] } } : undefined));
    await render(page());
    await click(button(document.body, "New key"));
    await type(name(), "build agent");
    await unmount();
    document.body.innerHTML = "";
    await render(page());
    await click(button(document.body, "New key"));
    expect(name()?.value).toBe("build agent");
  });
});
