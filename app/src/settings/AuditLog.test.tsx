// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { type Me, SessionProvider } from "../shell/session";
import { button, click, render, settle, type, unmount } from "../ui/form/testing";
import { type AuditEntry, AuditLog, actionText, targetText } from "./AuditLog";
import Settings from "./Settings";

const ADMIN: Me = { id: "me", email: "admin@example.org", name: "Admin", roles: ["admin"], permissions: [], photo_url: null };

const entry = (id: string, action: string, extra: Partial<AuditEntry> = {}): AuditEntry => ({
  id,
  at: "2026-12-20T10:00:00Z",
  actor_kind: "api_key",
  actor_id: "key-1",
  action,
  target: `target-${id}`,
  data: null,
  ...extra,
});

/** Answers `/api/v1/audit` from `pages` keyed by cursor ("" for the first page) and records every full path asked. */
function server(pages: Record<string, { items: AuditEntry[]; next_cursor: string | null }>, others: Record<string, unknown> = {}): string[] {
  const asked: string[] = [];
  useTransport({
    ...webTransport,
    request: (_method, path) => {
      asked.push(path);
      const url = new URL(path, "http://omz.test");
      const body =
        url.pathname === "/api/v1/audit"
          ? (pages[url.searchParams.get("cursor") ?? ""] ?? { items: [], next_cursor: null })
          : url.pathname === "/api/modules"
            ? { items: [] }
            : url.pathname === "/api/v1/people/p-ada"
              ? { id: "p-ada", name: "Ada Lovelace", email: "ada@example.org" }
              : ((others[url.pathname] as Record<string, unknown> | undefined) ?? { error: { code: "not_found", message: "not faked", hint: "" } });
      const status = "error" in body ? 404 : 200;
      return Promise.resolve({ status, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(body)) });
    },
  });
  return asked;
}

const audits = (asked: string[]) => asked.filter((path) => path.startsWith("/api/v1/audit")).map((path) => new URL(path, "http://omz.test").searchParams);
const rows = () => [...document.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));

async function open() {
  await render(
    <SessionProvider me={ADMIN} onSignOut={() => Promise.resolve()}>
      <AuditLog />
    </SessionProvider>,
  );
  await settle(250);
}

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Audit log", () => {
  it("lists the entries the server sends, with the outcome as the result", async () => {
    server({ "": { items: [entry("b", "people.update", { data: { outcome: "ok" } }), entry("a", "tasks.create")], next_cursor: null } });
    await open();
    const shown = rows();
    expect(shown.map((row) => row[2])).toEqual(["People: updated", "Tasks: created"]);
    expect(shown.map((row) => row[3])).toEqual(["target-b", "target-a"]);
    expect(shown.map((row) => row[4])).toEqual(["ok", "-"]);
    expect(button(document.body, "Load more")).toBeNull();
  });

  it("asks for the first page at once, with no wait for typing", async () => {
    const asked = server({ "": { items: [entry("a", "tasks.create")], next_cursor: null } });
    await render(
      <SessionProvider me={ADMIN} onSignOut={() => Promise.resolve()}>
        <AuditLog />
      </SessionProvider>,
    );
    await settle(20);
    expect(audits(asked)).toHaveLength(1);
    expect(rows().map((row) => row[2])).toEqual(["Tasks: created"]);
  });

  it("names the person in Who, with the key or agent that acted for them, and shows no ids", async () => {
    server({
      "": {
        items: [
          entry("e", "people.update", { actor_kind: "user", actor_id: "p-ada" }),
          entry("d", "people.update", { actor_kind: "user", actor_id: "p-gone" }),
          entry("c", "expenses.create", { actor_kind: "api_key", actor_id: "p-ada" }),
          entry("b", "tasks.create", { actor_kind: "api_key", actor_id: "p-gone" }),
          entry("a", "setup.finish", { actor_kind: "local_root", actor_id: null }),
        ],
        next_cursor: null,
      },
    });
    await open();
    await settle();
    expect(rows().map((row) => row[1])).toEqual([
      "Ada Lovelace",
      "Unknown person",
      "Ada Lovelace (API key)",
      "Unknown person (API key)",
      "Server administrator",
    ]);
    // The ids stay in the entry's sheet.
    await click(document.querySelectorAll("tbody tr")[2] ?? null);
    expect(document.querySelector("dialog")?.textContent).toContain("p-ada");
  });

  it("shows the empty state when nothing matches", async () => {
    server({ "": { items: [], next_cursor: null } });
    await open();
    expect(document.querySelector("table")).toBeNull();
    expect(document.querySelector(".ui-empty")).not.toBeNull();
  });

  it("sends the filters in the query string", async () => {
    const asked = server({ "": { items: [], next_cursor: null } });
    await open();
    await type(document.querySelector('[name="module"]'), "people");
    await type(document.querySelector('[name="action"]'), "people.update");
    await type(document.querySelector('[name="actor"]'), "key-1");
    await type(document.querySelector('[name="from"]'), "2026-12-01");
    await settle(250);
    const last = audits(asked).at(-1);
    expect(last?.get("module")).toBe("people");
    expect(last?.get("action")).toBe("people.update");
    expect(last?.get("actor")).toBe("key-1");
    expect(Number.isNaN(Date.parse(last?.get("from") ?? ""))).toBe(false);
    expect(last?.get("to")).toBeNull();
    expect(last?.get("cursor")).toBeNull();
  });

  it("appends the next page when Load more is pressed", async () => {
    const asked = server({
      "": { items: [entry("b", "people.update")], next_cursor: "c1" },
      c1: { items: [entry("a", "tasks.create")], next_cursor: null },
    });
    await open();
    await click(button(document.body, "Load more"));
    await settle();
    expect(rows().map((row) => row[2])).toEqual(["People: updated", "Tasks: created"]);
    expect(audits(asked).at(-1)?.get("cursor")).toBe("c1");
    expect(button(document.body, "Load more")).toBeNull();
  });

  it("names the target: a person, a module, or the name an entry gave it, and keeps the code for the sheet", async () => {
    const drive = "drive_item:2cf47654-c061-4782-b091-4f239d826dae$147200ca-f7c7-4d6b-b64e-a4bc50edcdf3!7007b6cb";
    server({
      "": {
        items: [
          entry("h", "people.update", { target: "person:p-ada" }),
          // A deleted person: no lookup answers, so the name comes from the entry that created them.
          entry("g", "people.delete", { target: "person:p-gone", data: {} }),
          entry("f", "people.create", { target: "person:p-gone", data: { email: "lin@example.org" } }),
          entry("e", "modules.disable", { target: "module:platform" }),
          entry("d", "meet.room_delete", { target: "meet_room:01a29347-0000-7000-8000-000000000000", data: { slug: "standup" } }),
          entry("c", "connections.delete", { target: "connection:tickets", data: { name: "Tickets" } }),
          entry("b", "x.links.update", { target: "x/links/01a2934a-0000-7000-8000-000000000000", data: { record: { title: "Holidays" } } }),
          entry("r", "connections.request.create", { target: "request:01a29360-0000-7000-8000-000000000000", data: { connection: "tickets", level: "read" } }),
          entry("a", "drive.files_upload", { target: drive }),
        ],
        next_cursor: null,
      },
    });
    await open();
    await settle();
    expect(rows().map((row) => row[3])).toEqual([
      "Ada Lovelace",
      "lin@example.org",
      "lin@example.org",
      "Builder",
      "standup",
      "Tickets",
      "Holidays",
      "tickets",
      "drive item 2cf47654…",
    ]);
    await click(document.querySelectorAll("tbody tr")[8] ?? null);
    expect(document.querySelector("dialog")?.textContent).toContain(drive);
  });

  it("names CRM, Expenses, Docs and Sign targets, and a deleted one by its last name, never by its id", async () => {
    const asked = server(
      {
        "": {
          items: [
            entry("n", "crm.companies.update", { target: "crm:companies:c-live" }),
            entry("m", "crm.deals.delete", { target: "crm:deals:d-gone", data: {} }),
            entry("l", "crm.people.delete", { target: "crm:people:p-1", data: { name: "Lin Example" } }),
            entry("k", "expenses.update", { target: "expense:e-live", data: { fields: ["merchant"] } }),
            entry("j", "expenses.delete", { target: "expense:e-gone", data: { receipts: 0 } }),
            entry("i", "docs.page_updated", { target: "page:pg-live", data: { fields: ["title"] } }),
            entry("h", "docs.page_trashed", { target: "page:pg-trash", data: { pages: 1 } }),
            entry("g", "docs.page_purged", { target: "page:pg-gone", data: { pages: 1 } }),
            entry("f", "docs.space_created", { target: "space:s-1", data: { kind: "team" } }),
            entry("e", "docs.attachment_deleted", { target: "attachment:a-1", data: { page: "pg-live" } }),
            entry("d", "sign.nda.send", { target: "sign.document:doc-1", data: { kind: "mutual" } }),
            entry("c", "sign.nda.update", { target: "sign.nda:mutual", data: { version: 2 } }),
            entry("b", "sign.admin_install", { target: "sign", data: null }),
            entry("a", "expenses.policy.set", { target: "expenses.policy", data: { currency: "USD" } }),
          ],
          next_cursor: null,
        },
      },
      {
        "/api/v1/crm/companies/c-live": { id: "c-live", name: "Example Corp" },
        "/api/v1/expenses/e-live": { id: "e-live", merchant: "Example Hardware", amount: "12.00", currency: "USD" },
        "/api/v1/docs/pages/pg-live": { id: "pg-live", title: "Q1 plan" },
        "/api/v1/docs/trash": { items: [{ id: "pg-trash", title: "Old notes", descendants: [] }], next_cursor: null },
        "/api/v1/docs/spaces/s-1": { id: "s-1", name: "Engineering" },
        "/api/v1/sign/documents/doc-1": { id: "doc-1", title: "Mutual NDA with Example Corp" },
      },
    );
    await open();
    await settle();
    await settle();
    expect(rows().map((row) => row[3])).toEqual([
      "Example Corp",
      "Deleted deal",
      "Lin Example",
      "Example Hardware",
      "Deleted expense",
      "Q1 plan",
      "Old notes",
      "Deleted page",
      "Engineering",
      "Attachment on Q1 plan",
      "Mutual NDA with Example Corp",
      "Mutual NDA",
      "Sign",
      "Expenses policy",
    ]);
    // A page is read without its content and without counting as a visit.
    expect(asked.filter((path) => path.startsWith("/api/v1/docs/pages/pg-live"))).toEqual(["/api/v1/docs/pages/pg-live?format=none&visit=false"]);
  });

  it("reads actions and targets as words, keeping the codes for the sheet", () => {
    expect(actionText("meet.room_delete")).toBe("Meetings: room deleted");
    expect(actionText("crm.companies.delete")).toBe("CRM: companies deleted");
    expect(actionText("modules.enable")).toBe("Modules: turned on");
    expect(actionText("people.update")).toBe("People: updated");
    expect(actionText("acme.thing_made")).toBe("Acme: thing made");
    expect(actionText("server.update_done")).toBe("Server: update done");
    expect(actionText("x.links.create")).toBe("Config API: links created");
    expect(actionText("platform.plugin_put")).toBe("Builder: plugin saved");
    expect(targetText("x/links/01a2925f-0000-7000-8000-000000000000")).toBe("x links 01a2925f");
    expect(targetText("platform/plugins/local.links")).toBe("platform plugins local.links");
    expect(targetText("crm:companies:01a2925f-0000-7000-8000-000000000000")).toBe("crm companies 01a2925f");
    expect(targetText("meet_room:01a2925f-0000-7000-8000-000000000000")).toBe("meet room 01a2925f");
    expect(targetText("module:off")).toBe("module off");
    expect(targetText("plain")).toBe("plain");
    expect(targetText(null)).toBe("-");
  });

  it("opens a titled sheet with every field and the data when a row is clicked", async () => {
    server({ "": { items: [entry("b", "people.update", { data: { outcome: "denied", field: "email" } })], next_cursor: null } });
    await open();
    await click(document.querySelector("tbody tr"));
    const dialog = document.querySelector("dialog");
    expect(dialog?.textContent).toContain("Audit entry");
    expect(dialog?.textContent).toContain("people.update");
    expect(dialog?.textContent).toContain("target-b");
    expect(JSON.parse(dialog?.querySelector("pre")?.textContent ?? "null")).toEqual({ outcome: "denied", field: "email" });
  });
});

const tabs = () => [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);

async function settings(me: Me) {
  server({});
  await render(
    <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
      <Settings />
    </SessionProvider>,
  );
  await settle();
}

describe("Settings tab", () => {

  it("shows Audit log to a person who holds audit:read", async () => {
    await settings({ ...ADMIN, roles: ["member"], permissions: ["audit:read"] });
    expect(tabs()).toContain("Audit log");
  });

  it("hides Audit log from a person without audit:read", async () => {
    await settings({ ...ADMIN, roles: ["member"], permissions: [] });
    expect(tabs()).not.toContain("Audit log");
  });
});
