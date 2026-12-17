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
});
