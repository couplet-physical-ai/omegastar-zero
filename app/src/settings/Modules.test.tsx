// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Me, SessionProvider } from "../shell/session";
import { ToastProvider } from "../ui";
import { button, type Call, click, fakeApi, fieldError, invalid, type Reply, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { engineTiming } from "./moduleList";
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

const withToasts = () => (
  <SessionProvider me={ADMIN} onSignOut={() => Promise.resolve()}>
    <ToastProvider>
      <Modules />
    </ToastProvider>
  </SessionProvider>
);

/** Opens a module's actions menu and picks `action` in it. */
async function pickAction(module: string, action: string) {
  await click(document.querySelector(`[aria-label="Actions for ${module}"]`));
  await click([...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === action) ?? null);
}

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

/** What `services.list` says of the Wiki service module in these tests. */
const WIKI = { id: "wiki", name: "Wiki", version: "1.2.0", enabled: true, status: "running", detail: "", description: "", source: { kind: "image", value: "ghcr.io/org/wiki:1.2.0" } };
type Wiki = typeof WIKI;

/** The row of the Wiki service module. */
const wikiRow = () => [...document.querySelectorAll('ul[aria-label="Service modules"] .ui-list-item')].find((row) => row.querySelector(".ui-list-item__title")?.textContent === "Wiki") ?? null;

/** A server with the Wiki service module as `wiki()` says (the handlers may change it), answering `extra` for the rest. */
function serviceServer(wiki: () => Wiki, extra: (call: Call) => Reply | undefined = () => undefined) {
  return fakeApi((call) => {
    if (call.path === "/api/modules") return { status: 200, body: { items: [MODULES[0], { id: "wiki", name: "Wiki", enabled: wiki().enabled, kind: "service" }] } };
    if (call.path === "/api/v1/services/catalog") return { status: 200, body: { items: [] } };
    if (call.path === "/api/v1/services/backups") return { status: 200, body: { items: [], next_cursor: null } };
    if (call.method === "GET" && call.path === "/api/v1/services") return { status: 200, body: { items: [wiki()], next_cursor: null } };
    return extra(call);
  });
}

describe("A service module that does not run", () => {
  it("says what happened and what to do under a failed module, with the command for its logs and an Update button", async () => {
    serviceServer(() => ({ ...WIKI, status: "failed", detail: "the image could not be pulled" }));
    await render(page());
    await settle();
    const row = wikiRow();
    expect(row?.querySelector(".settings__svc-line")?.textContent).toBe("wiki · 1.2.0 · failed");
    expect(row?.querySelector(".settings__svc-line .ui-status")?.className).toContain("ui-tone--error");
    expect(row?.querySelector(".settings__svc-trouble")?.textContent).toContain("The image could not be pulled.");
    expect(row?.querySelector(".settings__svc-trouble code")?.textContent).toBe("omzero modules logs wiki");
    expect(row?.querySelector('[aria-label="Update Wiki"]')).not.toBeNull();
  });

  it("says nothing more than its line while a module runs", async () => {
    serviceServer(() => WIKI);
    await render(page());
    await settle();
    const row = wikiRow();
    expect(row?.querySelector(".settings__svc-line .ui-status")?.className).toContain("ui-tone--ok");
    expect(row?.querySelector(".settings__svc-trouble")).toBeNull();
    expect(row?.querySelector('[aria-label="Update Wiki"]')).toBeNull();
  });

  it("does not report a module that was turned on but does not answer as a success", async () => {
    let wiki: Wiki = { ...WIKI, enabled: false, status: "stopped" };
    const calls = serviceServer(
      () => wiki,
      ({ method, path }) => {
        if (method !== "PATCH" || path !== "/api/modules/wiki") return undefined;
        wiki = { ...wiki, enabled: true, status: "unhealthy", detail: "no answer on /healthz within 90 s" };
        return { status: 200, body: { id: "wiki", name: "Wiki", enabled: true, kind: "service" } };
      },
    );
    await render(withToasts());
    await settle();
    expect(wikiRow()?.querySelector(".settings__svc-trouble")).toBeNull();
    await click(document.querySelector('[aria-label="Wiki enabled"]'));
    await settle();
    expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([{ enabled: true }]);
    expect(document.querySelector(".ui-toast .ui-tone--warn")).not.toBeNull();
    expect(document.querySelector(".ui-toast .ui-tone--ok")).toBeNull();
    expect(wikiRow()?.querySelector(".settings__svc-line .ui-status")?.className).toContain("ui-tone--warn");
    expect(wikiRow()?.querySelector(".settings__svc-trouble code")?.textContent).toBe("omzero modules logs wiki");
  });

  it("updates a failed module from its row by reading its source again", async () => {
    let wiki: Wiki = { ...WIKI, status: "failed", detail: "the image could not be pulled" };
    const calls = serviceServer(
      () => wiki,
      ({ method, path }) => {
        if (method !== "PUT" || path !== "/api/v1/services/wiki") return undefined;
        wiki = { ...WIKI, version: "1.2.1" };
        return { status: 200, body: wiki };
      },
    );
    await render(withToasts());
    await settle();
    await click(wikiRow()?.querySelector('[aria-label="Update Wiki"]') ?? null);
    expect(document.querySelector("dialog[open] .ui-dialog__title")?.textContent).toContain("Wiki");
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(mark("manifest")).toBe("Optional");
    await submit(field("manifest"));
    await settle();
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{}]);
    expect(document.querySelector(".ui-toast .ui-tone--ok")).not.toBeNull();
    expect(wikiRow()?.querySelector(".settings__svc-line")?.textContent).toBe("wiki · 1.2.1 · running");
    expect(wikiRow()?.querySelector(".settings__svc-trouble")).toBeNull();
  });

  it("asks for the new manifest to update a module that was installed from a pasted one", async () => {
    const calls = serviceServer(() => ({ ...WIKI, source: { kind: "inline", value: "" } }));
    await render(page());
    await settle();
    await pickAction("Wiki", "Update…");
    expect(mark("manifest")).toBe("Required");
    await submit(field("manifest"));
    expect(fieldError(field("manifest"))).not.toBeNull();
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });
});

describe("Remove a service module", () => {
  it("keeps the dialog and the choice when the removal fails", async () => {
    const calls = server(({ method }) => (method === "DELETE" ? { status: 503, body: { error: { code: "db_busy", message: "the database is busy", hint: "" } } } : undefined));
    await render(page());
    await settle();
    await pickAction("Wiki", "Remove…");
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
    await pickAction("Wiki", "Remove…");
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

/** Every built-in module in the order a server lists them, and one service module. */
const ALL = [
  ["setup", "Setup"],
  ["access", "Access"],
  ["platform", "Platform"],
  ["people", "People"],
  ["connections", "Connections"],
  ["passwords", "Passwords"],
  ["chat", "Chat"],
  ["docs", "Docs"],
  ["erp", "ERP"],
  ["sign", "Sign"],
  ["drive", "Drive"],
  ["meet", "Meetings"],
  ["tasks", "Tasks"],
  ["notify", "Notifications"],
  ["mentions", "Mentions"],
  ["mcp", "MCP"],
  ["services", "Service modules"],
  ["proxmox", "Proxmox"],
  ["ui", "Sidebar"],
  ["expenses", "Expenses"],
  ["crm", "CRM"],
  ["audit", "Audit"],
].map(([id, name]) => ({ id, name, enabled: true, kind: "built_in" }));
const HELLO = { id: "hello", name: "Hello", enabled: true, kind: "service" };
/** A service module named Notes; several can be installed under different ids. */
const notes = (id: string) => ({ id, name: "Notes", enabled: true, kind: "service" });

const titles = (list: string) =>
  [...document.querySelectorAll(`ul[aria-label="${list}"] .ui-list-item__title`)].map((title) => title.textContent);
const rowOf = (title: string) =>
  [...document.querySelectorAll(".ui-list-item")].find((row) => row.querySelector(".ui-list-item__title")?.textContent === title);
const engineOf = (title: string) => rowOf(title)?.querySelector(".settings__engine")?.textContent ?? null;

function serve(modules: object[], extra: (call: Call) => Reply | undefined = () => undefined) {
  return fakeApi((call) => {
    if (call.path === "/api/modules") return { status: 200, body: { items: modules } };
    if (call.path === "/api/v1/services/catalog") return { status: 200, body: { items: [] } };
    if (call.path === "/api/v1/services/backups") return { status: 200, body: { items: [], next_cursor: null } };
    return extra(call);
  });
}

describe("the module list", () => {
  it("uses the sidebar's names and order, required and admin-only modules after, and lists Service modules once", async () => {
    serve([...ALL, HELLO]);
    await render(page());
    await settle();
    expect(titles("Built in")).toEqual(["Tasks", "Chat", "Docs", "Drive", "Meetings", "ERP", "Expenses", "CRM", "Sign", "People", "Connections", "Passwords", "Proxmox"]);
    expect(titles("System")).toEqual(["Access", "Builder", "Audit log", "MCP", "Mentions", "Notifications", "Sidebar"]);
    expect(titles("Service modules")).toEqual(["Service hosting", "Hello"]);
    const everyTitle = [...document.querySelectorAll(".ui-list-item__title")].map((title) => title.textContent);
    expect(everyTitle).not.toContain("Platform");
    expect(everyTitle).not.toContain("Setup");
    expect(everyTitle.filter((title) => title === "Service modules")).toEqual([]);
    expect([...document.querySelectorAll(".ui-group")].filter((group) => group.textContent?.startsWith("Service modules"))).toHaveLength(1);
  });

  it("says in one line what each module does, never just Built in or Plugin, and gives each its own glyph", async () => {
    serve([...ALL, HELLO], ({ path }) =>
      path === "/api/v1/services"
        ? { status: 200, body: { items: [{ id: "hello", version: "0.1.0", status: "running", description: "Send a greeting to a colleague." }] } }
        : undefined,
    );
    await render(page());
    await settle();
    const metas = [...document.querySelectorAll(".settings__modules ul:not([aria-label='Add-ons']) .ui-list-item__meta")].map((meta) => meta.textContent ?? "");
    // Every module but Setup, the hosting row included, and Hello.
    expect(metas).toHaveLength(ALL.length);
    for (const meta of metas) {
      expect(meta.length).toBeGreaterThan(12);
      expect(meta).not.toMatch(/^(Built in|Plugin)$/);
      expect(meta).not.toContain("\u2014");
    }
    expect(rowOf("Drive")?.querySelector(".ui-list-item__meta")?.textContent).toBe("Files and folders, shared with people or by link");
    expect(rowOf("Access")?.querySelector(".ui-list-item__meta")?.textContent).toBe("Who can sign in and what each role may do · Required");
    expect([...(rowOf("Hello")?.querySelectorAll(".settings__svc-line") ?? [])].map((line) => line.textContent)).toEqual([
      "hello · 0.1.0 · running",
      "Send a greeting to a colleague.",
    ]);
    // Only a service module, which brings no glyph of its own, shows the box.
    const boxed = ["Mentions", "Sidebar", "Audit log", "Builder"].filter((title) => rowOf(title)?.querySelector(".settings__module-icon svg path")?.getAttribute("d")?.startsWith("M12 3 4 7"));
    expect(boxed).toEqual([]);
  });

  it("tells two service modules with one name apart by id, version and status, read from the services list", async () => {
    const calls = serve([...ALL, notes("notes"), notes("notes_team"), notes("notes_old")], ({ path }) =>
      path === "/api/v1/services"
        ? {
            status: 200,
            body: {
              items: [
                { id: "notes", version: "1.2.0", status: "running", description: "Shared notes." },
                { id: "notes_team", version: "0.9.1", status: "unhealthy", description: "Team notes." },
                { id: "notes_old", version: "0.3.0", status: "failed", description: "" },
              ],
            },
          }
        : undefined,
    );
    await render(page());
    await settle();
    const rows = [...document.querySelectorAll('ul[aria-label="Service modules"] .ui-list-item')].slice(1);
    expect(rows.map((row) => row.querySelector(".ui-list-item__title")?.textContent)).toEqual(["Notes", "Notes", "Notes"]);
    expect(rows.map((row) => row.querySelector(".settings__svc-line")?.textContent)).toEqual([
      "notes · 1.2.0 · running",
      "notes_team · 0.9.1 · unhealthy",
      "notes_old · 0.3.0 · failed",
    ]);
    expect(rows.map((row) => row.querySelector(".settings__svc-line .ui-status")?.className)).toEqual([
      "ui-status ui-tone--ok",
      "ui-status ui-tone--warn",
      "ui-status ui-tone--error",
    ]);
    // A module whose manifest says nothing still says what kind of module it is.
    expect(rows[2]?.querySelectorAll(".settings__svc-line")[1]?.textContent).toBe("Service module");
    expect(calls.filter((call) => call.path.startsWith("/api/v1/services/") && call.path !== "/api/v1/services/catalog" && call.path !== "/api/v1/services/backups")).toEqual([]);
  });

  it("shows each engine's state beside On, with an Open link to the page that installs it", async () => {
    const calls = serve(ALL, ({ path }) => {
      if (path === "/api/v1/crm/status") return { status: 200, body: { state: "off" } };
      if (path === "/api/v1/drive/admin/status") return { status: 200, body: { phase: "absent", enabled: false, ready: false, busy: false } };
      if (path === "/api/v1/sign/admin/status") return { status: 200, body: { phase: "absent", enabled: false, health: "missing", problem: null } };
      if (path === "/api/v1/erp/info") return { status: 200, body: { configured: false, status: "installing", company: null } };
      if (path === "/api/v1/tasks/admin/status") return { status: 200, body: { healthy: true, engine_url: "http://engine", problem: null } };
      return undefined;
    });
    await render(page());
    await settle();
    expect(["CRM", "Drive", "Sign", "ERP", "Tasks"].map(engineOf)).toEqual(["Not installedOpen", "Not installedOpen", "Not installedOpen", "InstallingOpen", "ReadyOpen"]);
    expect(rowOf("CRM")?.querySelector(".settings__engine .ui-status")?.className).toContain("ui-tone--neutral");
    expect(rowOf("Tasks")?.querySelector(".settings__engine .ui-status")?.className).toContain("ui-tone--ok");
    expect(["CRM", "Drive", "Sign", "ERP", "Tasks"].map((title) => rowOf(title)?.querySelector(`a[aria-label="Open ${title}"]`)?.getAttribute("href"))).toEqual([
      "/crm",
      "/drive/admin",
      "/sign/admin",
      "/erp",
      "/tasks",
    ]);
    // Modules without an engine show On alone, and no engine route is read twice.
    expect(["Chat", "Docs", "Expenses", "People"].map(engineOf)).toEqual([null, null, null, null]);
    const reads = calls.map((call) => call.path).filter((path) => /\/(status|info)$/.test(path));
    expect(reads.toSorted()).toEqual(["/api/v1/crm/status", "/api/v1/drive/admin/status", "/api/v1/erp/info", "/api/v1/sign/admin/status", "/api/v1/tasks/admin/status"]);
    // Drive's colored state is a dot and the text color, never a border.
    expect(rowOf("Drive")?.querySelector(".settings__engine .ui-dot")).not.toBeNull();
  });

  it("shows nothing while a state is unknown, and reads no engine of a module that is off", async () => {
    const modules = ALL.map((module) => (module.id === "drive" ? { ...module, enabled: false } : module));
    const calls = serve(modules, ({ path }) => {
      if (path === "/api/v1/crm/status") return { status: 500, body: { error: { code: "internal", message: "boom", hint: "" } } };
      if (path === "/api/v1/sign/admin/status") return { status: 200, body: { phase: "installed", enabled: true, health: "ready", problem: null } };
      return undefined;
    });
    await render(page());
    await settle();
    expect(calls.some((call) => call.path === "/api/v1/drive/admin/status")).toBe(false);
    expect(engineOf("Drive")).toBeNull();
    expect(rowOf("Drive")?.textContent).toContain("Off");
    expect(engineOf("CRM")).toBeNull();
    expect(engineOf("Sign")).toBe("ReadyOpen");
  });

  it("reads Sign's state from its admin status, never the costly sign/info, and names an engine that is down", async () => {
    const down = { code: "sign_engine_down", message: "the signing engine does not run", hint: "" };
    const calls = serve(ALL, ({ path }) => {
      if (path === "/api/v1/sign/admin/status") {
        return { status: 200, body: { phase: "installed", enabled: true, health: "stopped", problem: down } };
      }
      return undefined;
    });
    await render(page());
    await settle();
    expect(engineOf("Sign")).toBe("Needs attentionOpen");
    expect(calls.some((call) => call.path === "/api/v1/sign/info")).toBe(false);
  });

  it("reads an installing engine again until it is ready", async () => {
    engineTiming.recheckMs = 20;
    let reads = 0;
    serve(ALL, ({ path }) => {
      if (path !== "/api/v1/crm/status") return undefined;
      reads += 1;
      return { status: 200, body: { state: reads < 3 ? "installing" : "ready" } };
    });
    await render(page());
    await settle();
    expect(engineOf("CRM")).toBe("InstallingOpen");
    await settle(80);
    expect(engineOf("CRM")).toBe("ReadyOpen");
    const settled = reads;
    await settle(80);
    expect(reads).toBe(settled);
    engineTiming.recheckMs = 10_000;
  });
});
