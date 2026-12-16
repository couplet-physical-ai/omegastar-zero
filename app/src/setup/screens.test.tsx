// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { button, click, fakeApi, fieldError, render, storedDrafts, submit, type, unmount } from "../ui/form/testing";
import { AdminScreen, DatabaseScreen, DomainScreen } from "./screens";

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;
const refused = (code: string, message: string, hint = "Check the request against the API reference.") => ({ status: 400, body: { error: { code, message, hint } } });

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  useTransport(webTransport);
  document.body.innerHTML = "";
});

describe("the first admin step", () => {
  it("shows the server's refusal on its field, keeps the values across a remount and never stores the password", async () => {
    const calls = fakeApi(({ path }) => (path === "/api/setup/admin" ? refused("invalid_email", "the email address is not valid") : undefined));
    const created: unknown[] = [];
    const screen = () => <AdminScreen onCreated={async (answer) => void created.push(answer)} />;
    let host = await render(screen());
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
  it("shows a refused domain with the server's hint on the field and keeps it", async () => {
    let skipped = false;
    fakeApi(({ path, body }) => {
      if (path !== "/api/setup/domain") return undefined;
      if ((body as { domain: string | null }).domain === null) {
        skipped = true;
        return { status: 200, body: { steps: [], done: false } };
      }
      return refused("invalid_domain", "bad.example is not a domain name", "Use a DNS name such as work.example.com.");
    });
    const chosen: Array<string | null> = [];
    const host = await render(<DomainScreen onChosen={(domain) => chosen.push(domain)} />);
    await type(field(host, "domain"), "bad.example");
    await submit(field(host, "domain"));
    expect(fieldError(field(host, "domain"))).toBe("Bad.example is not a domain name. Use a DNS name such as work.example.com.");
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
    const calls = fakeApi(({ path }) => (path === "/api/setup/database" ? refused("database_unreachable", "cannot connect to the database", "Check the host, port, user and password.") : undefined));
    const host = await render(<DatabaseScreen />);
    await type(field(host, "url"), "postgres://db.example.com/work");
    await submit(field(host, "url"));
    expect(fieldError(field(host, "url"))).toBe("The connection string names no user.");
    expect(calls).toHaveLength(0);

    await type(field(host, "url"), "postgres://omz:hunter2-pass@db.example.com/work");
    await submit(field(host, "url"));
    expect(calls).toHaveLength(1);
    expect(fieldError(field(host, "url"))).toBe("Cannot connect to the database. Check the host, port, user and password.");
    expect(storedDrafts()).not.toContain("hunter2-pass");
  });
});
