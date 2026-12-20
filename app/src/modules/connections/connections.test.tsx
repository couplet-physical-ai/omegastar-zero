// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import ConnectionsPage from "./index";

const CONNECTION = {
  id: "c1",
  name: "Files",
  slug: "files",
  description: "",
  base_url: "https://files.example",
  auth_kind: "bearer",
  auth_parameter: null,
  secret_set: false,
  my_access: null,
};

const empty = { items: [], next_cursor: null };

function lists(path: string) {
  if (path === "/api/v1/connections") return { status: 200, body: { items: [CONNECTION], can_admin: true } };
  if (path === "/api/v1/connections/requests" || path === "/api/v1/connections/grants" || path === "/api/v1/connections/call-log") return { status: 200, body: empty };
  if (path === "/api/v1/access/groups") return { status: 200, body: empty };
  if (path === "/api/modules") return { status: 200, body: { items: [] } };
  return undefined;
}

const field = (name: string) => document.querySelector(`dialog [name="${name}"]`) as HTMLInputElement;
/** The Required or Optional mark of the field whose label or legend starts with `text`. */
const mark = (text: string) =>
  [...document.querySelectorAll("dialog .ui-field__label")].find((label) => label.textContent?.startsWith(text))?.querySelector(".ui-field__mark")?.textContent;

async function open(label: string) {
  const host = await render(<ConnectionsPage />);
  await settle();
  await click(button(host, label));
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Add a connection", () => {
  it("keeps the typed fields but never the secret when the save fails, shows the reason on its field, and Try again sends them", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/connections") {
        attempt += 1;
        if (attempt === 1) return { status: 409, body: { error: { code: "already_exists", message: "a record with this key already exists", hint: "" } } };
        return { status: 201, body: { ...CONNECTION, id: "c2", name: "Billing", slug: "billing", base_url: "https://billing.example" } };
      }
      if (method === "PUT") return { status: 200, body: empty };
      return lists(path);
    });
    await open("Add connection");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement).toBe(field("name"));
    await type(field("name"), "Billing");
    await type(field("slug"), "billing");
    await type(field("base_url"), "https://billing.example");
    await type(field("secret"), "sk-live-123456");
    await submit(field("name"));

    expect(fieldError(field("slug"))).toBe("A record with this key already exists.");
    expect(field("name").value).toBe("Billing");
    expect(field("base_url").value).toBe("https://billing.example");
    expect(field("secret").value).toBe("sk-live-123456");
    expect(storedDrafts()).toContain("Billing");
    expect(storedDrafts()).not.toContain("sk-live-123456");

    await submit(field("name"));
    const writes = calls.filter((call) => call.method !== "GET");
    expect(writes.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/v1/connections",
      "POST /api/v1/connections",
      "PUT /api/v1/connections/billing/secret",
      "PUT /api/v1/connections/billing/approvers",
    ]);
    expect(writes[1]?.body).toMatchObject({ name: "Billing", slug: "billing", base_url: "https://billing.example", auth_kind: "bearer", auth_parameter: null });
    expect(writes[2]?.body).toEqual({ secret: "sk-live-123456" });
    expect(storedDrafts()).toBe("");
  });

  it("checks the fields on the page before it sends anything", async () => {
    const calls = fakeApi(({ path }) => lists(path));
    await open("Add connection");
    await type(field("slug"), "Bad Slug");
    await type(field("base_url"), "https://billing.example/?key=1");
    await submit(field("slug"));
    expect(fieldError(field("name"))).toBe("Name is required.");
    expect(fieldError(field("slug"))).toBe("Use lowercase letters, digits and dashes.");
    expect(fieldError(field("base_url"))).toBe("Leave the query string and # part out of the address.");

    await type(field("name"), "Billing");
    await type(field("slug"), "billing");
    await type(field("base_url"), "https://billing.example");
    expect(mark("Authentication")).toBe("Required");
    expect(mark("Upstream secret")).toBe("Optional");
    expect(mark("Approver groups")).toBe("Optional");
    await click(document.querySelector('dialog input[name="auth-kind"][value="header"]'));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(mark("Header name")).toBe("Required");
    expect(field("auth_parameter").getAttribute("aria-required")).toBe("true");
    await submit(field("name"));
    expect(fieldError(field("auth_parameter"))).toBe("Header name is required.");
    expect(calls.some((call) => call.method !== "GET")).toBe(false);

    await click(document.querySelector('dialog input[name="auth-kind"][value="query"]'));
    await submit(field("name"));
    expect(fieldError(field("auth_parameter"))).toBe("Query parameter is required.");
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("shows the field the server names when it turns a value down", async () => {
    fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/connections") return invalid("invalid_auth_parameter", "auth_parameter is not a valid header name", { auth_parameter: "use a valid HTTP header name" });
      return lists(path);
    });
    await open("Add connection");
    await type(field("name"), "Billing");
    await type(field("slug"), "billing");
    await type(field("base_url"), "https://billing.example");
    await click(document.querySelector('dialog input[name="auth-kind"][value="query"]'));
    await type(field("auth_parameter"), "key");
    await submit(field("name"));
    expect(fieldError(field("auth_parameter"))).toBe("Use a valid HTTP header name.");
  });
});

describe("Withdraw a request", () => {
  const mine = { id: "r1", requester: "p1", connection_id: "c1", connection_slug: "files", level: "read", reason: "Reports", status: "pending", decided_by: null, created_at: "2026-12-01T10:00:00Z", decided_at: null };

  it("offers Withdraw only on your own pending request, asks, then deletes it", async () => {
    let withdrawn = false;
    const calls = fakeApi(({ method, path }) => {
      if (method === "DELETE" && path === "/api/v1/connections/requests/r1") {
        withdrawn = true;
        return { status: 204, body: null };
      }
      if (path === "/api/v1/connections/requests") {
        const others = { ...mine, id: "r2", requester: "p2", connection_slug: "billing", can_decide: true, can_withdraw: false };
        return { status: 200, body: { items: withdrawn ? [others] : [{ ...mine, can_decide: false, can_withdraw: true }, others], next_cursor: null } };
      }
      return lists(path);
    });
    const host = await render(<ConnectionsPage />);
    await settle();
    await click(button(host, "Requests · 2"));
    const withdraws = [...host.querySelectorAll("button")].filter((one) => one.textContent === "Withdraw");
    expect(withdraws).toHaveLength(1);
    await click(withdraws[0] ?? null);
    const confirm = document.querySelector('dialog[role="alertdialog"]');
    expect(confirm?.textContent).toContain("Withdraw your request for Files?");
    await submit(confirm?.querySelector("form") ?? null);
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/connections/requests/r1"]);
    expect([...host.querySelectorAll("button")].some((one) => one.textContent === "Withdraw")).toBe(false);
  });
});

describe("Request access", () => {
  it("keeps the reason when the server turns it down and shows why on the field", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/connections/requests") return invalid("invalid_reason", "A reason is required", { reason: "reason must contain 1 to 2000 characters" });
      return lists(path);
    });
    await open("Request access");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(mark("Access level")).toBe("Required");
    expect(document.activeElement).toBe(document.querySelector('dialog input[name="request-level"][value="read"]'));
    await submit(field("reason"));
    expect(fieldError(field("reason"))).toBe("Reason for access is required.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await type(field("reason"), "Monthly report");
    await submit(field("reason"));
    expect(fieldError(field("reason"))).toBe("Reason must contain 1 to 2000 characters.");
    expect(field("reason").value).toBe("Monthly report");
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ connection_slug: "files", level: "read", reason: "Monthly report" });
  });
});

const row = (id: string, slug: string) => ({ id, requester: "p2", connection_id: "c1", connection_slug: slug, level: "read", reason: "Reports", status: "pending", created_at: "2026-12-01T10:00:00Z", can_decide: true, can_withdraw: false });
const services = () => [...document.querySelectorAll(".ui-table tbody tr")].map((tr) => tr.querySelector("td")?.textContent);

describe("A linked request", () => {
  const requests = [row("r1", "files"), row("r2", "billing"), row("r3", "files")];
  const serve = () => fakeApi(({ path }) => {
    if (path === "/api/v1/connections/requests") return { status: 200, body: { items: requests, next_cursor: null } };
    if (path === "/api/v1/connections/grants") return { status: 200, body: { items: [{ id: "g1", connection_slug: "billing", target_kind: "person", target_id: "p2", level: "read", expires_at: null, revoked_at: null, can_revoke: false }], next_cursor: null } };
    return lists(path);
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("opens Requests with the linked request first and marked, and shows names where the catalogue knows them", async () => {
    window.history.replaceState(null, "", "/connections?section=approvals&request=r2");
    serve();
    await render(<ConnectionsPage />);
    await settle();
    expect(services()).toEqual(["billing", "Files", "Files"]);
    const marked = document.querySelectorAll("[data-linked-request]");
    expect(marked).toHaveLength(1);
    expect(marked[0]?.getAttribute("data-linked-request")).toBe("r2");
    expect(marked[0]?.closest("tr")).toBe(document.querySelector(".ui-table tbody tr"));
  });

  it("changes nothing for an unknown request, and grants show the name too", async () => {
    window.history.replaceState(null, "", "/connections?section=approvals&request=nope");
    serve();
    const host = await render(<ConnectionsPage />);
    await settle();
    expect(services()).toEqual(["Files", "billing", "Files"]);
    expect(document.querySelector("[data-linked-request]")).toBeNull();
    await click(button(host, "Grants"));
    expect(services()).toEqual(["billing"]);
  });
});

describe("An empty catalogue", () => {
  it("offers Add connection once, in the header, and the empty state points to it", async () => {
    fakeApi(({ path }) => (path === "/api/v1/connections" ? { status: 200, body: { items: [], can_admin: true } } : lists(path)));
    const host = await render(<ConnectionsPage />);
    await settle();
    expect(host.textContent).toContain("No connections yet");
    expect(host.textContent).toContain("Add a service with Add connection above");
    expect([...host.querySelectorAll("button")].filter((item) => item.textContent === "Add connection")).toHaveLength(1);
    // nothing to call yet, so no developer example either
    expect(host.textContent).not.toContain("curl");
  });

  it("keeps the code examples folded away once there is a connection to call", async () => {
    fakeApi(({ path }) => lists(path));
    const host = await render(<ConnectionsPage />);
    await settle();
    const howto = host.querySelector<HTMLDetailsElement>("details.connections-howto");
    expect(howto?.querySelector("summary")?.textContent).toBe("Call a connection from code");
    expect(howto?.open).toBe(false);
  });

  it("fills the examples in with this server's address and a real connection's slug", async () => {
    fakeApi(({ path }) => lists(path));
    const host = await render(<ConnectionsPage />);
    await settle();
    const code = [...host.querySelectorAll("details.connections-howto pre")].map((pre) => pre.textContent ?? "");
    expect(code[0]).toContain(`${window.location.origin}/api/v1/connections/files/proxy/v1/items`);
    expect(code[1]).toBe("omzero connections proxy path files v1/items");
    expect(code.join(" ")).not.toMatch(/your-server|<slug>/);
  });
});
