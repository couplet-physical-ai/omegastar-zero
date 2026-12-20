// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ToastProvider } from "../../ui";
import { button, choose, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { PluginsTab } from "./PluginsTab";

const field = (name: string) => document.body.querySelector(`[name="${name}"]`) as HTMLInputElement;
const mark = (name: string) => document.body.querySelector(`label[for="${field(name).id}"] .ui-field__mark`)?.textContent;
const openDialog = () => [...document.body.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) ?? null;

const EVERYONE = { everyone: true, people: [], roles: [], groups: [] };
const version = (v: string) => ({ version: v, digest: v, source: { kind: "upload" }, created_at: "2026-12-01T10:00:00Z" });

/** Chooses `file` in a file input, as a person picking it in the browser's file dialog does. */
async function pick(input: HTMLInputElement, file: File) {
  await act(async () => {
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const withToasts = () => (
  <ToastProvider>
    <PluginsTab />
  </ToastProvider>
);

describe("Remove a plugin", () => {
  it("asks first, naming the pages and versions that go, and removes nothing until confirmed", async () => {
    let removed = false;
    const board = { id: "acme.board", name: "Board", enabled: true, audience: EVERYONE, current_version: "2.0.0", contributes: { pages: [{ id: "board", title: "Board", component: "./Board" }] }, versions: [version("2.0.0"), version("1.0.0")] };
    const calls = fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/platform/plugins") return { status: 200, body: { items: removed ? [] : [board] } };
      if (method === "DELETE" && path === "/api/v1/platform/plugins/acme.board") {
        removed = true;
        return { status: 204, body: null };
      }
      return undefined;
    });
    const host = await render(<PluginsTab />);
    await settle();
    await click(host.querySelector("tbody tr"));
    await click(button(document.body, "Remove"));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    const confirm = openDialog();
    expect(confirm?.getAttribute("role")).toBe("alertdialog");
    expect(confirm?.querySelector(".ui-dialog__title")?.textContent).toContain("Board");
    const description = confirm?.querySelector(".ui-dialog__description")?.textContent ?? "";
    expect(description).toContain("2.0.0");
    expect(description).toContain("1.0.0");

    await click(button(confirm as HTMLElement, "Cancel"));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    await click(button(document.body, "Remove"));
    await submit(button(openDialog() as HTMLElement, "Remove plugin"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/platform/plugins/acme.board"]);
    expect(openDialog()).toBeNull();
    expect(host.querySelector("tbody tr")).toBeNull();
  });
});

/** A plugin with version 1.0.0 that takes an upload of 2.0.0 and answers it with `warnings`. */
function uploadServer(warnings: string[]) {
  let versions = [version("1.0.0")];
  let current = "1.0.0";
  return fakeApi(({ method, path, body }) => {
    if (method === "GET" && path === "/api/v1/platform/plugins") return { status: 200, body: { items: [{ id: "acme.board", name: "Board", enabled: true, audience: EVERYONE, current_version: current, versions }] } };
    if (method === "POST" && path === "/api/v1/platform/plugins/acme.board/versions") {
      // As the server does: a stored version becomes current.
      versions = [version("2.0.0"), ...versions];
      current = "2.0.0";
      return { status: 201, body: { version: "2.0.0", digest: "b", warnings } };
    }
    if (method === "PATCH" && path === "/api/v1/platform/plugins/acme.board") {
      current = (body as { current_version: string }).current_version;
      return { status: 200, body: { id: "acme.board", name: "Board", enabled: true, audience: EVERYONE, current_version: current, versions } };
    }
    return undefined;
  });
}

describe("Upload a new version", () => {
  it("uploads the archive from the drawer, keeps the version before current when asked, and shows the server's warnings", async () => {
    const calls = uploadServer(["the bundle has no remoteEntry.js, the remote entry clients load"]);
    const host = await render(withToasts());
    await settle();
    await click(host.querySelector("tbody tr"));
    await click(button(document.body, "Upload new version"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(mark("bundle")).toBe("Required");
    await submit(field("bundle"));
    expect(fieldError(field("bundle"))).not.toBeNull();
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await pick(field("bundle"), new File(["zip"], "board-2.0.0.zip", { type: "application/zip" }));
    expect(field("current").checked).toBe(true);
    await click(field("current"));
    await submit(field("bundle"));
    await settle();

    const sent = calls.filter((call) => call.method !== "GET");
    expect(sent.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/v1/platform/plugins/acme.board/versions", "PATCH /api/v1/platform/plugins/acme.board"]);
    expect(String(sent[0]?.body)).toContain('name="bundle"');
    expect(sent[1]?.body).toEqual({ current_version: "1.0.0" });
    expect(document.body.querySelector(".ui-toast .ui-tone--warn")).not.toBeNull();
    const warnings = document.body.querySelector('[aria-label="Warnings about version 2.0.0"]');
    expect(warnings?.textContent).toContain("remoteEntry.js");
    expect(warnings?.querySelector(".ui-tone--warn .ui-dot")).not.toBeNull();
    const rows = [...document.body.querySelectorAll(".bd-versions li")].map((row) => row.textContent);
    expect(rows.find((row) => row?.startsWith("1.0.0"))).toContain("Current");
  });

  it("leaves a clean upload current, with no warnings and no second call", async () => {
    const calls = uploadServer([]);
    const host = await render(withToasts());
    await settle();
    await click(host.querySelector("tbody tr"));
    await click(button(document.body, "Upload new version"));
    await pick(field("bundle"), new File(["zip"], "board-2.0.0.zip", { type: "application/zip" }));
    await submit(field("bundle"));
    await settle();
    expect(calls.filter((call) => call.method !== "GET").map((call) => call.method)).toEqual(["POST"]);
    expect(document.body.querySelector(".ui-toast .ui-tone--ok")).not.toBeNull();
    expect(document.body.querySelector('[aria-label="Warnings about version 2.0.0"]')).toBeNull();
  });
});

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Plugin versions", () => {
  it("deletes a version that is not current after asking, and offers no Delete on the current one", async () => {
    let gone = false;
    const versions = () => [
      { version: "2.0.0", digest: "b", source: { kind: "upload" }, created_at: "2026-12-02T10:00:00Z" },
      ...(gone ? [] : [{ version: "1.0.0", digest: "a", source: { kind: "upload" }, created_at: "2026-12-01T10:00:00Z" }]),
    ];
    const calls = fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/platform/plugins") {
        return { status: 200, body: { items: [{ id: "acme.board", name: "Board", enabled: true, audience: { everyone: true, people: [], roles: [], groups: [] }, current_version: "2.0.0", versions: versions() }] } };
      }
      if (method === "DELETE" && path === "/api/v1/platform/plugins/acme.board/versions/1.0.0") {
        gone = true;
        return { status: 204, body: null };
      }
      return undefined;
    });
    const host = await render(<PluginsTab />);
    await settle();
    await click(host.querySelector("tbody tr"));
    expect(document.body.querySelector('[aria-label="Delete version 2.0.0"]')).toBeNull();
    await click(document.body.querySelector('[aria-label="Delete version 1.0.0"]'));
    const confirm = document.body.querySelector('dialog[role="alertdialog"]');
    expect(confirm?.textContent).toContain("Delete version 1.0.0 of Board?");
    await submit(confirm?.querySelector("form") ?? null);
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/platform/plugins/acme.board/versions/1.0.0"]);
    expect(document.body.querySelector('[aria-label="Delete version 1.0.0"]')).toBeNull();
  });
});

describe("Service module plugins", () => {
  const WIKI_UI = {
    id: "service.wiki",
    name: "Wiki",
    enabled: true,
    audience: EVERYONE,
    current_version: "1.2.0",
    versions: ["1.2.0", "1.1.0"].map((v) => ({ version: v, digest: v, source: { kind: "url", url: `/modules/wiki/ui/remoteEntry.js?v=${v}` }, created_at: "2026-12-01T10:00:00Z" })),
  };

  it("shows a service module's UI read-only, managed in Settings › Modules, with no switch, Remove or upload", async () => {
    const calls = fakeApi(({ method, path }) => (method === "GET" && path === "/api/v1/platform/plugins" ? { status: 200, body: { items: [WIKI_UI] } } : undefined));
    const host = await render(<PluginsTab />);
    await settle();
    const row = host.querySelector("tbody tr");
    expect(row?.querySelector('[role="switch"]')).toBeNull();
    expect(row?.querySelector(".ui-status")?.className).toContain("ui-tone--ok");
    expect(row?.textContent).toContain("Settings › Modules");

    await click(row ?? null);
    const drawer = openDialog() as HTMLElement;
    expect(drawer.querySelector('[role="switch"]')).toBeNull();
    for (const action of ["Remove", "Upload new version", "Make current", "Save audience"]) expect(button(drawer, action)).toBeNull();
    expect(drawer.querySelector('[aria-label="Delete version 1.1.0"]')).toBeNull();
    await click(button(drawer, "Open Settings › Modules"));
    expect(window.location.pathname).toBe("/settings/modules");
    expect(openDialog()).toBeNull();
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("keeps service. ids for service modules when registering", async () => {
    const calls = fakeApi(({ method, path }) => (method === "GET" && path === "/api/v1/platform/plugins" ? { status: 200, body: { items: [] } } : undefined));
    const host = await render(<PluginsTab />);
    await settle();
    await click(button(host, "Register plugin"));
    await type(field("id"), "service.board");
    await type(field("name"), "Board");
    await type(field("url"), "https://plugins.example.com/board/remoteEntry.js");
    await submit(field("id"));
    expect(fieldError(field("id"))).not.toBeNull();
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });
});

describe("Register a plugin", () => {
  it("keeps what was typed when the server refuses the URL and shows why on the URL field", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/platform/plugins") return { status: 200, body: { items: [] } };
      if (method === "PUT" && path === "/api/v1/platform/plugins/acme.board") return { status: 200, body: { id: "acme.board", name: "Board", enabled: false, audience: { everyone: false, people: [], roles: [], groups: [] }, current_version: null } };
      if (method === "POST" && path === "/api/v1/platform/plugins/acme.board/versions") return invalid("invalid_input", "url: its host is not in the plugins.url_hosts setting", { url: "its host is not in the plugins.url_hosts setting" });
      return undefined;
    });
    const host = await render(<PluginsTab />);
    await settle();
    await click(button(host, "Register plugin"));
    await type(field("id"), "acme.board");
    await type(field("name"), "Board");
    await type(field("url"), "https://elsewhere.example.com/remoteEntry.js");
    await submit(field("id"));

    expect(fieldError(field("url"))).toBe("Its host is not in the plugins.url_hosts setting.");
    expect(field("id").value).toBe("acme.board");
    expect(field("name").value).toBe("Board");
    expect(field("url").value).toBe("https://elsewhere.example.com/remoteEntry.js");
    expect(storedDrafts()).toContain("acme.board");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("tells about the server's warnings on a registered bundle instead of dropping them", async () => {
    let items: unknown[] = [];
    fakeApi(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/platform/plugins") return { status: 200, body: { items } };
      if (method === "PUT" && path === "/api/v1/platform/plugins/acme.board") return { status: 200, body: { id: "acme.board", name: "Board", enabled: false, audience: EVERYONE, current_version: null } };
      if (method === "POST" && path === "/api/v1/platform/plugins/acme.board/versions") {
        items = [{ id: "acme.board", name: "Board", enabled: true, audience: EVERYONE, current_version: "r1", versions: [version("r1")] }];
        return { status: 201, body: { version: "r1", digest: "a", warnings: ["no exposes: add omegastar-plugin.json with exposes so pages can render the plugin"] } };
      }
      return undefined;
    });
    const host = await render(withToasts());
    await settle();
    await click(button(host, "Register plugin"));
    await type(field("id"), "acme.board");
    await type(field("name"), "Board");
    await choose(field("source"), "file");
    await pick(field("bundle"), new File(["zip"], "board.zip", { type: "application/zip" }));
    await submit(field("id"));
    await settle();
    expect(document.body.querySelector(".ui-toast .ui-tone--warn")).not.toBeNull();
    expect(document.body.querySelector(".ui-toast")?.textContent).toContain("omegastar-plugin.json");
    await click(host.querySelector("tbody tr"));
    expect(document.body.querySelector('[aria-label="Warnings about version r1"]')?.textContent).toContain("omegastar-plugin.json");
  });

  it("refuses an id that is registered already, so registering never renames a plugin or clears its description", async () => {
    const calls = fakeApi(({ method, path }) =>
      method === "GET" && path === "/api/v1/platform/plugins" ? { status: 200, body: { items: [{ id: "acme.board", name: "Board", description: "Team board", enabled: true, audience: EVERYONE, current_version: "1.0.0" }] } } : undefined,
    );
    const host = await render(<PluginsTab />);
    await settle();
    await click(button(host, "Register plugin"));
    await type(field("id"), "acme.board");
    await type(field("name"), "Board 2");
    await type(field("url"), "https://plugins.example.com/board/remoteEntry.js");
    await submit(field("id"));
    expect(fieldError(field("id"))).not.toBeNull();
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("checks the id, the name and the chosen source on the page before it sends anything", async () => {
    const calls = fakeApi(({ method, path }) => (method === "GET" && path === "/api/v1/platform/plugins" ? { status: 200, body: { items: [] } } : undefined));
    const host = await render(<PluginsTab />);
    await settle();
    await click(button(host, "Register plugin"));
    expect(unmarkedFields(document.body)).toEqual([]);
    expect([mark("id"), mark("name"), mark("source"), mark("url")]).toEqual(["Required", "Required", "Optional", "Required"]);
    expect(field("url").getAttribute("aria-required")).toBe("true");
    await type(field("id"), "Board");
    await submit(field("id"));
    expect(fieldError(field("id"))).toBe("Use 2-4 dot-separated lowercase parts, such as acme.board.");
    expect(fieldError(field("name"))).toBe("Name is required.");
    expect(fieldError(field("url"))).toBe("Remote entry URL is required.");
    await choose(field("source"), "file");
    expect(field("url")).toBeNull();
    expect(mark("bundle")).toBe("Required");
    expect(field("bundle").getAttribute("aria-required")).toBe("true");
    expect(unmarkedFields(document.body)).toEqual([]);
    await submit(field("id"));
    expect(fieldError(field("bundle"))).toBe("Bundle file is required.");
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("says who gets a registered plugin under a legend that marks the audience optional", async () => {
    fakeApi(({ method, path }) =>
      method === "GET" && path === "/api/v1/platform/plugins"
        ? { status: 200, body: { items: [{ id: "acme.board", name: "Board", enabled: true, audience: { everyone: false, people: [], roles: ["member"], groups: [] }, current_version: "1.0.0" }] } }
        : undefined,
    );
    const host = await render(<PluginsTab />);
    await settle();
    await click(host.querySelector("tbody tr"));
    const legend = [...document.body.querySelectorAll("legend")].find((element) => element.textContent?.startsWith("Who gets it"));
    expect(legend?.textContent).toBe("Who gets itOptional");
    expect(unmarkedFields(document.body)).toEqual([]);
  });
});
