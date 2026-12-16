// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { button, click, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { AdminScreen, DatabaseScreen, DomainScreen, SsoScreen } from "./screens";

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;
/** A setup refusal as `SetupError::Field` sends it: the field named, what to fix in the message. */
const refused = (code: string, name: string, message: string) => invalid(code, message, { [name]: message });

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  useTransport(webTransport);
  document.body.innerHTML = "";
});

describe("the first admin step", () => {
  it("shows the server's refusal on its field, keeps the values across a remount and never stores the password", async () => {
    const calls = fakeApi(({ path }) => (path === "/api/setup/admin" ? refused("invalid_email", "email", "the email address is not valid") : undefined));
    const created: unknown[] = [];
    const screen = () => <AdminScreen onCreated={async (answer) => void created.push(answer)} />;
    let host = await render(screen());
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "name"), "Ada Admin");
    await type(field(host, "email"), "ada@example.com");
    await type(field(host, "password"), "long enough secret");
    await submit(field(host, "name"));

    expect(calls).toHaveLength(1);
    expect(fieldError(field(host, "email"))).toBe("The email address is not valid.");
    expect(field(host, "name").value).toBe("Ada Admin");
    expect(field(host, "password").value).toBe("long enough secret");
    expect(created).toEqual([]);
    expect(storedDrafts()).not.toContain("long enough secret");

    await unmount();
    host = await render(screen());
    expect(field(host, "name").value).toBe("Ada Admin");
    expect(field(host, "email").value).toBe("ada@example.com");
    expect(field(host, "password").value).toBe("");
  });

  it("checks the fields on the page before it sends anything", async () => {
    const calls = fakeApi(() => undefined);
    const host = await render(<AdminScreen onCreated={async () => undefined} />);
    await type(field(host, "name"), "Ada Admin");
    await type(field(host, "email"), "ada@localhost");
    await type(field(host, "password"), "short");
    await submit(field(host, "name"));
    expect(fieldError(field(host, "email"))).toBe("Enter an email address like name@example.com.");
    expect(fieldError(field(host, "password"))).toBe("Password needs at least 8 characters.");
    expect(calls).toHaveLength(0);
  });
});

describe("the domain step", () => {
  it("shows a refused domain with what to fix on the field and keeps it", async () => {
    let skipped = false;
    fakeApi(({ path, body }) => {
      if (path !== "/api/setup/domain") return undefined;
      if ((body as { domain: string | null }).domain === null) {
        skipped = true;
        return { status: 200, body: { steps: [], done: false } };
      }
      return refused("invalid_domain", "domain", "bad.example is not a domain name, such as work.example.com");
    });
    const chosen: Array<string | null> = [];
    const host = await render(<DomainScreen onChosen={(domain) => chosen.push(domain)} />);
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "domain"), "bad.example");
    await submit(field(host, "domain"));
    expect(fieldError(field(host, "domain"))).toBe("Bad.example is not a domain name, such as work.example.com.");
    expect(field(host, "domain").value).toBe("bad.example");
    expect(storedDrafts()).toContain("bad.example");
    expect(chosen).toEqual([]);

    await click(button(host, "Skip, use the address"));
    expect(skipped).toBe(true);
    expect(chosen).toEqual([null]);
    expect(storedDrafts()).toBe("");
  });
});

describe("the database step", () => {
  it("checks the connection string on the page and never stores it", async () => {
    const calls = fakeApi(({ path }) => (path === "/api/setup/database" ? refused("database_unreachable", "url", "the database did not answer within 5 s") : undefined));
    const host = await render(<DatabaseScreen />);
    expect(unmarkedFields(host)).toEqual([]);
    expect(field(host, "url").getAttribute("aria-required")).toBe("true");
    await type(field(host, "url"), "postgres://db.example.com/work");
    await submit(field(host, "url"));
    expect(fieldError(field(host, "url"))).toBe("The connection string names no user.");
    expect(calls).toHaveLength(0);

    await type(field(host, "url"), "postgres://omz:hunter2-pass@db.example.com/work");
    await submit(field(host, "url"));
    expect(calls).toHaveLength(1);
    expect(fieldError(field(host, "url"))).toBe("The database did not answer within 5 s.");
    expect(storedDrafts()).not.toContain("hunter2-pass");
  });
});

describe("the Google sign-in step", () => {
  it("marks both credentials Required", async () => {
    fakeApi(() => undefined);
    const host = await render(<SsoScreen domain="work.example.com" />);
    expect(unmarkedFields(host)).toEqual([]);
    expect(field(host, "clientId").getAttribute("aria-required")).toBe("true");
    expect(field(host, "clientSecret").getAttribute("aria-required")).toBe("true");
  });
});
