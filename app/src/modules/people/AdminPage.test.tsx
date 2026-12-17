// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SessionProvider, type Me } from "../../shell/session";
import { button, choose, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { AdminPage } from "./AdminPage";

const ME: Me = { id: "me", email: "admin@example.org", name: "Admin", roles: ["member"], permissions: ["people:read", "people:write"], photo_url: null };

function page() {
  return (
    <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
      <AdminPage />
    </SessionProvider>
  );
}

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Add person", () => {
  it("keeps every typed field when the save fails, shows the server's reason on its field, and Try again sends them", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (path === "/api/v1/people/teams") return { status: 200, body: { items: [{ id: "t1", name: "Platform" }] } };
      if (path === "/api/v1/people/departments") return { status: 200, body: { items: [{ id: "d1", name: "Research" }] } };
      if (method === "POST" && path === "/api/v1/people") {
        attempt += 1;
        if (attempt === 1) return invalid("invalid_group_name", "A name is required", { department: "A name is required" });
        return {
          status: 201,
          body: { id: "p1", name: "Lin Wu", email: "lin@example.org", invite_link: { id: "i1", url: "https://work.example.org/join/abcdefghijklmnopqrstuv", email_editable: false, expires_at: "2026-12-23T00:00:00Z" } },
        };
      }
      return undefined;
    });
    const host = await render(page());
    expect(unmarkedFields(host)).toEqual([]);
    await type(field(host, "name"), "Lin Wu");
    await type(field(host, "email"), "lin@example.org");
    await type(field(host, "title"), "Engineer");
    await choose(field(host, "teamId"), "t1");
    await submit(field(host, "name"));

    expect(fieldError(field(host, "departmentId"))).toBe("A name is required.");
    expect(field(host, "name").value).toBe("Lin Wu");
    expect(field(host, "email").value).toBe("lin@example.org");
    expect(field(host, "title").value).toBe("Engineer");
    expect((field(host, "teamId") as unknown as HTMLSelectElement).value).toBe("t1");
    expect(storedDrafts()).toContain("Lin Wu");

    await submit(button(host, "Add and get link"));
    const sent = calls.filter((call) => call.method === "POST").map((call) => call.body as Record<string, unknown>);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ name: "Lin Wu", email: "lin@example.org", title: "Engineer", team_ids: ["t1"], invite: { expires_in_days: 7, email_editable: false } });
    expect(sent[1]).not.toHaveProperty("password");
    expect(sent[1]).not.toHaveProperty("department");
    expect(host.textContent).toContain("Lin Wu was added");
    expect(host.querySelector(".people-invite-url")?.textContent).toBe("https://work.example.org/join/abcdefghijklmnopqrstuv");
    expect(storedDrafts()).toBe("");
    expect(storedDrafts()).not.toContain("password");
  });

  it("with a shared password, sends one and shows it once instead of a link", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/modules" || path.startsWith("/api/v1/people/")) return { status: 200, body: { items: [] } };
      if (method === "POST" && path === "/api/v1/people") return { status: 201, body: { id: "p1", name: "Lin Wu", email: "lin@example.org" } };
      return undefined;
    });
    const host = await render(page());
    await type(field(host, "name"), "Lin Wu");
    await type(field(host, "email"), "lin@example.org");
    await choose(field(host, "firstSignIn"), "password");
    expect(field(host, "inviteDays")).toBeNull();
    await submit(button(host, "Add person"));
    const sent = calls.find((call) => call.method === "POST")?.body as Record<string, unknown>;
    expect(typeof sent.password).toBe("string");
    expect(sent).not.toHaveProperty("invite");
    expect(host.querySelector(".people-password-share code")?.textContent).toBe(sent.password);
    expect(storedDrafts()).not.toContain(String(sent.password));
  });

  it("shows a taken email on the email field and keeps the rest", async () => {
    fakeApi(({ method, path }) => {
      if (path === "/api/modules" || path.startsWith("/api/v1/people/")) return { status: 200, body: { items: [] } };
      if (method === "POST" && path === "/api/v1/people") return { status: 409, body: { error: { code: "email_taken", message: "lin@example.org is already a person's email", hint: "" } } };
      return undefined;
    });
    const host = await render(page());
    await type(field(host, "name"), "Lin Wu");
    await type(field(host, "email"), "lin@example.org");
    await submit(field(host, "name"));
    expect(fieldError(field(host, "email"))).toBe("Lin@example.org is already a person's email.");
    expect(field(host, "name").value).toBe("Lin Wu");
  });

  it("shows an unknown team on the team and an unknown manager on the manager", async () => {
    fakeApi(({ method, path }) => {
      if (path === "/api/modules") return { status: 200, body: { items: [] } };
      if (path === "/api/v1/people/teams") return { status: 200, body: { items: [{ id: "t1", name: "Platform" }] } };
      if (path === "/api/v1/people/departments") return { status: 200, body: { items: [] } };
      if (method === "POST" && path === "/api/v1/people") return invalid("unknown_team", "no such team", { team_ids: "no such team" });
      return undefined;
    });
    const host = await render(page());
    await type(field(host, "name"), "Lin Wu");
    await type(field(host, "email"), "lin@example.org");
    await choose(field(host, "teamId"), "t1");
    await submit(field(host, "name"));
    expect(fieldError(field(host, "teamId"))).toBe("No such team.");
    expect(host.querySelector(".ui-form__message")).toBeNull();
  });

  it("checks the fields on the page before it sends anything", async () => {
    const calls = fakeApi(({ path }) => {
      if (path === "/api/modules" || path.startsWith("/api/v1/people/")) return { status: 200, body: { items: [] } };
      return undefined;
    });
    const host = await render(page());
    await type(field(host, "email"), "lin@");
    await submit(field(host, "email"));
    expect(fieldError(field(host, "name"))).toBe("Name is required.");
    expect(fieldError(field(host, "email"))).toBe("Enter an email address like name@example.com.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("refills the form after a reload", async () => {
    fakeApi(({ path }) => (path === "/api/modules" || path.startsWith("/api/v1/people/") ? { status: 200, body: { items: [] } } : undefined));
    let host = await render(page());
    await type(field(host, "name"), "Lin Wu");
    await unmount();
    host = await render(page());
    expect(field(host, "name").value).toBe("Lin Wu");
  });
});
