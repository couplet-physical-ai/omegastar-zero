// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, choose, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { PluginsTab } from "./PluginsTab";

const field = (name: string) => document.body.querySelector(`[name="${name}"]`) as HTMLInputElement;
const mark = (name: string) => document.body.querySelector(`label[for="${field(name).id}"] .ui-field__mark`)?.textContent;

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
