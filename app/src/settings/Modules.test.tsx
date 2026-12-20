// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Me, SessionProvider } from "../shell/session";
import { button, type Call, click, fakeApi, fieldError, invalid, type Reply, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { Modules } from "./Modules";

const ADMIN: Me = { id: "me", email: "admin@example.org", name: "Admin", roles: ["admin"], permissions: [], photo_url: null };
const MODULES = [
  { id: "services", name: "Services", enabled: true, kind: "built_in" },
  { id: "wiki", name: "Wiki", enabled: true, kind: "service" },
];

const page = () => (
  <SessionProvider me={ADMIN} onSignOut={() => Promise.resolve()}>
    <Modules />
  </SessionProvider>
);

const field = (name: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
const mark = (name: string) => document.querySelector(`label[for="${field(name)?.id}"] .ui-field__mark`)?.textContent;

function server(extra: (call: Call) => Reply | undefined = () => undefined) {
  return fakeApi((call) => {
    if (call.path === "/api/modules") return { status: 200, body: { items: MODULES } };
    if (call.path === "/api/v1/services/catalog") return { status: 200, body: { items: [] } };
    return extra(call);
  });
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Install a service module", () => {
  it("keeps the source when the server refuses its manifest and shows why under it", async () => {
    const calls = server(({ method, path }) =>
      method === "POST" && path === "/api/v1/services" ? invalid("invalid_manifest", "the manifest has no id") : undefined,
    );
    await render(page());
    await settle();
    await click(button(document.body, "Install a service module"));
    await type(field("source"), "ghcr.io/org/wiki:1.0.0");
    await submit(field("source"));
    expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([{ source: "ghcr.io/org/wiki:1.0.0" }]);
    expect(fieldError(field("source"))).toBe("The manifest has no id.");
    expect(field("source")?.value).toBe("ghcr.io/org/wiki:1.0.0");
    expect(storedDrafts()).toContain("ghcr.io/org/wiki:1.0.0");
  });

  it("checks the two fields before it sends anything", async () => {
    const calls = server();
    await render(page());
    await settle();
    await click(button(document.body, "Install a service module"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect([mark("source"), mark("manifest")]).toEqual(["Required", "Required"]);
    await type(field("manifest"), "{not json");
    expect([mark("source"), mark("manifest")]).toEqual(["Optional", "Required"]);
    await submit(field("manifest"));
    expect(fieldError(field("manifest"))).toMatch(/^The manifest is not JSON/);
    await type(field("manifest"), "");
    await submit(field("manifest"));
    expect(fieldError(field("source"))).toBe("Give a manifest URL or image, or paste omz-module.json.");
    expect(fieldError(field("manifest"))).toBe("Paste omz-module.json, or give a manifest URL or image above.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await type(field("source"), "ghcr.io/org/wiki:1.0.0");
    expect([mark("source"), mark("manifest")]).toEqual(["Required", "Optional"]);
    expect(fieldError(field("manifest"))).toBeNull();
  });
});

describe("Remove a service module", () => {
  it("keeps the dialog and the choice when the removal fails", async () => {
    const calls = server(({ method }) => (method === "DELETE" ? { status: 503, body: { error: { code: "db_busy", message: "the database is busy", hint: "" } } } : undefined));
    await render(page());
    await settle();
    await click(document.querySelector('[aria-label="Remove Wiki"]'));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(button(document.body, "Remove")?.className).toContain("danger");
    expect(document.activeElement).toBe(field("purge"));
    await click(field("purge"));
    await submit(field("purge"));
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/services/wiki"]);
    expect((field("purge") as HTMLInputElement).checked).toBe(true);
    expect(document.body.textContent).toContain("The database is busy.");
    expect(storedDrafts()).toBe("");
  });

  it("reads the sidebar layout again once the module is gone, so its pages leave the sidebar without a reload", async () => {
    const calls = server(({ method }) => (method === "DELETE" ? { status: 204, body: null } : undefined));
    await render(page());
    await settle();
    await click(document.querySelector('[aria-label="Remove Wiki"]'));
    await submit(field("purge"));
    await settle();
    const deleted = calls.findIndex((call) => call.method === "DELETE");
    expect(calls[deleted]?.path).toBe("/api/v1/services/wiki");
    const after = calls.slice(deleted + 1).map((call) => `${call.method} ${call.path}`);
    expect(after).toContain("GET /api/v1/platform/layout");
    expect(after).toContain("GET /api/modules");
  });
});

describe("Backups", () => {
  const BACKUPS = [
    { id: "erp", file: "erp-20261216T093005000Z.dump", bytes: 2_400_000, created_at: "2026-12-16T09:30:05Z" },
    { id: "wiki", file: "wiki-20261215T080000000Z.dump", bytes: 512, created_at: "2026-12-15T08:00:00Z" },
  ];

  it("lists the kept backups and deletes one after a plain confirm", async () => {
    let kept = [...BACKUPS];
    const calls = server(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/services/backups") return { status: 200, body: { items: kept, next_cursor: null } };
      if (method === "DELETE" && path === "/api/v1/services/erp/backups/erp-20261216T093005000Z.dump") {
        kept = kept.slice(1);
        return { status: 204 };
      }
      return undefined;
    });
    await render(page());
    await settle();
    expect(document.body.textContent).toContain("erp-20261216T093005000Z.dump");
    expect(document.body.textContent).toContain("2.3 MB");
    await click(document.querySelector('[aria-label="Delete backup erp-20261216T093005000Z.dump"]'));
    const confirm = button(document.body, "Delete backup");
    expect(confirm?.className).toContain("danger");
    expect(document.querySelector('dialog[open] input')).toBeNull();
    await submit(confirm);
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/services/erp/backups/erp-20261216T093005000Z.dump"]);
    expect(document.body.textContent).not.toContain("erp-20261216T093005000Z.dump");
    expect(document.body.textContent).toContain("wiki-20261215T080000000Z.dump");
  });

  it("shows no backups to members", async () => {
    const calls = server(({ path }) => (path === "/api/v1/services/backups" ? { status: 200, body: { items: BACKUPS, next_cursor: null } } : undefined));
    await render(
      <SessionProvider me={{ ...ADMIN, roles: ["member"] }} onSignOut={() => Promise.resolve()}>
        <Modules />
      </SessionProvider>,
    );
    await settle();
    expect(calls.some((call) => call.path === "/api/v1/services/backups")).toBe(false);
    expect(document.body.textContent).not.toContain("erp-20261216T093005000Z.dump");
  });
});
