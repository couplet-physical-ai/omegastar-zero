// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, click, fakeApi, fieldError, render, settle, type, unmarkedFields, unmount } from "../ui/form/testing";
import { GoogleLock } from "./GoogleLock";
import { emailAllowed, lockTestPath, parseDomains } from "./googleLockRules";

const LOCK = { enabled: false, domains: ["example.com"], google_configured: true, has_domain: true, tested_email: null, tested_at: null };
const TESTED = { ...LOCK, tested_email: "ada@example.com", tested_at: "2026-12-20 10:00:00.000000+00" };

const domainsField = () => document.querySelector<HTMLTextAreaElement>('[name="domains"]');
const lockSwitch = () => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Only allow Google sign-in"]');

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

async function show(lock: unknown, put?: (body: unknown) => { status: number; body?: unknown }) {
  const urls: string[] = [];
  const calls = fakeApi(({ method, path, body }) => {
    if (path !== "/api/v1/access/google-lock") return undefined;
    if (method === "GET") return { status: 200, body: lock };
    if (method === "PUT" && put) return put(body);
    return undefined;
  });
  await render(<GoogleLock navigate={(url) => urls.push(url)} />);
  await settle();
  return { calls, urls };
}

describe("Google-only sign-in", () => {
  it("keeps the switch off until a test sign-in from an allowed address exists", async () => {
    await show(LOCK);
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(lockSwitch()?.disabled).toBe(true);
    expect(document.body.textContent).toContain("Test Google sign-in with an address in these domains first.");
    expect(document.body.textContent).not.toContain("Signed in as");
  });

  it("keeps the switch off without Google sign-in, and with a test from another domain", async () => {
    await show({ ...TESTED, google_configured: false });
    expect(lockSwitch()?.disabled).toBe(true);
    expect(button(document.body, "Test Google sign-in")?.disabled).toBe(true);
    await unmount();
    document.body.innerHTML = "";
    await show({ ...TESTED, tested_email: "ada@elsewhere.org" });
    expect(lockSwitch()?.disabled).toBe(true);
    expect(document.body.textContent).toContain("Signed in as ada@elsewhere.org");
    await unmount();
    document.body.innerHTML = "";
    // A server reached by its IP address has no domain for the lock.
    await show({ ...TESTED, has_domain: false });
    expect(lockSwitch()?.disabled).toBe(true);
    expect(document.body.textContent).toContain("Give the server a domain first.");
  });

  it("asks first, then sends the lock with the domains", async () => {
    const { calls } = await show(TESTED, (body) => ({ status: 200, body: { ...TESTED, ...(body as object) } }));
    expect(document.body.textContent).toContain("Signed in as ada@example.com");
    await type(domainsField(), "example.com\nexample.org");
    expect(lockSwitch()?.disabled).toBe(false);
    await click(lockSwitch());
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("Only allow Google sign-in?");
    expect(dialog.textContent).toContain("Everyone must sign in with a Google Workspace account in example.com, example.org.");
    expect(dialog.textContent).toContain("API keys keep working.");
    expect(dialog.textContent).toContain("omzero server google-lock-off");
    // The question opens on Cancel.
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(0);
    await click(button(dialog, "Turn on"));
    await settle();
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ enabled: true, domains: ["example.com", "example.org"] }]);
    expect(lockSwitch()?.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector("dialog[open]")).toBeNull();
  });

  it("shows the server's refusal when the test sign-in does not count", async () => {
    const { calls } = await show(TESTED, () => ({
      status: 409,
      body: { error: { code: "google_lock_untested", message: "sign in with an allowed Google account first", hint: "" } },
    }));
    await click(lockSwitch());
    await click(button(document.querySelector("dialog[open]") as HTMLElement, "Turn on"));
    await settle();
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(document.body.textContent).toContain("Sign in with an allowed Google account first");
    expect(lockSwitch()?.getAttribute("aria-checked")).toBe("false");
  });

  it("shows a domain the server refuses on the field", async () => {
    await show(TESTED, () => ({ status: 400, body: { error: { code: "invalid_domains", message: "invalid", hint: "", fields: { domains: "example.com is not allowed" } } } }));
    await click(lockSwitch());
    await click(button(document.querySelector("dialog[open]") as HTMLElement, "Turn on"));
    await settle();
    expect(fieldError(domainsField())).toBe("example.com is not allowed.");
  });

  it("turns the lock off without asking", async () => {
    const { calls } = await show({ ...TESTED, enabled: true }, (body) => ({ status: 200, body: { ...TESTED, ...(body as object) } }));
    await click(lockSwitch());
    await settle();
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ enabled: false, domains: ["example.com"] }]);
  });

  it("goes to the test sign-in with the domains typed in", async () => {
    const { urls } = await show(LOCK);
    await type(domainsField(), "Example.com, @example.org\nexample.com");
    await click(button(document.body, "Test Google sign-in"));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/api/v1/access/google-lock/test?domains=example.com,example.org");
  });

  it("checks the domains before the test sign-in", async () => {
    const { urls } = await show(LOCK);
    await type(domainsField(), "not a domain");
    await click(button(document.body, "Test Google sign-in"));
    expect(urls).toEqual([]);
    expect(fieldError(domainsField())).toContain("is not a domain");
  });
});

describe("Google lock helpers", () => {
  it("parses domains and matches addresses", () => {
    expect(parseDomains(" A.com,b.org\n\na.com ")).toEqual(["a.com", "b.org"]);
    expect(lockTestPath(["a.com", "b.org"])).toBe("/api/v1/access/google-lock/test?domains=a.com,b.org");
    expect(emailAllowed("x@A.com", ["a.com"])).toBe(true);
    expect(emailAllowed("x@sub.a.com", ["a.com"])).toBe(false);
    expect(emailAllowed(null, ["a.com"])).toBe(false);
  });
});
