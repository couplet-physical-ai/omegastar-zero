// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../../../../ui/form/testing";
import { setDocsTransport } from "../../data/store";
import type { DocSpace } from "../../data/types";
import { KEY_RULE } from "../../rules";
import { CreateSpaceDialog } from "./CreateSpaceDialog";

const SPACES = "/api/v1/docs/spaces";
const TAKEN_HINT = "Pick another key; keys of deleted spaces stay reserved until the space is purged.";
const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement;
const mark = (name: string) => field(name).labels?.[0]?.querySelector(".ui-field__mark")?.textContent;

let made: DocSpace[];
const dialog = () => <CreateSpaceDialog onClose={() => undefined} onCreated={(s) => made.push(s)} />;

beforeEach(() => {
  sessionStorage.clear();
  setDocsTransport(null);
  made = [];
});
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
  setDocsTransport(null);
});

describe("Create a space", () => {
  it("keeps every field when the server refuses, shows why on the field, and creates on the next try", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path, body }) => {
      if (method === "GET" && path === SPACES) return { status: 200, body: { items: [{ key: "ENG", name: "Engineering" }], next_cursor: null } };
      if (method !== "POST" || path !== SPACES) return undefined;
      attempt += 1;
      if (attempt === 1) return { status: 409, body: { error: { code: "docs_space_key_taken", message: "space key PTL is already used", hint: TAKEN_HINT } } };
      if (attempt === 2) return invalid("docs_text_too_long", "description is too long", { description: "Description is at most 4000 characters" });
      return { status: 201, body: { ...(body as object), id: "s1", kind: "team" } };
    });
    await render(dialog());
    await type(field("name"), "Pump test lab");
    expect(field("key").value).toBe("PTL");
    await type(field("description"), "Bench tests");
    await submit(field("name"));

    expect(fieldError(field("key"))).toBe(`Another space already uses PTL. Pick a different key. ${TAKEN_HINT}`);
    expect(field("key").getAttribute("aria-invalid")).toBe("true");
    expect([field("name").value, field("key").value, field("description").value]).toEqual(["Pump test lab", "PTL", "Bench tests"]);
    expect(storedDrafts()).toContain("Bench tests");

    await type(field("key"), "PTL2");
    expect(fieldError(field("key"))).toBeNull();
    await submit(field("name"));
    expect(fieldError(field("description"))).toBe("Description is at most 4000 characters.");
    expect(field("description").value).toBe("Bench tests");

    await submit(field("name"));
    const sent = calls.filter((c) => c.method === "POST").map((c) => c.body);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ kind: "team", name: "Pump test lab", key: "PTL2", description: "Bench tests" });
    expect(made.map((s) => s.key)).toEqual(["PTL2"]);
    expect(storedDrafts()).toBe("");
  });

  it("a taken key as the server answers it now (400, error.fields.key) shows on the key in people's words", async () => {
    fakeApi(({ method, path }) => {
      if (method === "GET" && path === SPACES) return { status: 200, body: { items: [], next_cursor: null } };
      if (method === "POST" && path === SPACES) return invalid("docs_space_key_taken", "Another space uses this key", { key: "Another space uses this key" });
      return undefined;
    });
    await render(dialog());
    await type(field("name"), "Pump test lab");
    await submit(field("name"));
    expect(fieldError(field("key"))).toBe("Another space already uses PTL. Pick a different key.");
    expect(document.querySelector(".ui-form__message")).toBeNull();
  });

  it("checks the name and the key on the page before anything is sent", async () => {
    const calls = fakeApi(({ method, path }) => (method === "GET" && path === SPACES ? { status: 200, body: { items: [{ key: "ENG", name: "Engineering" }], next_cursor: null } } : undefined));
    await render(dialog());
    expect(unmarkedFields(document.body)).toEqual([]);
    expect([mark("name"), mark("key"), mark("description")]).toEqual(["Required", "Required", "Optional"]);
    expect(field("description").getAttribute("placeholder")).toBeNull();
    await submit(field("name"));
    expect(fieldError(field("name"))).toBe("Name is required.");
    expect(fieldError(field("key"))).toBe("Key is required.");
    await type(field("name"), "Engineering");
    await type(field("key"), "ENG");
    await submit(field("name"));
    expect(fieldError(field("key"))).toBe("Another space already uses ENG. Pick a different key.");
    await type(field("key"), "9LAB");
    await submit(field("name"));
    expect(field("key").value).toBe("9LAB");
    expect(fieldError(field("key"))).toBe(KEY_RULE);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("fills the form again after a reload", async () => {
    fakeApi(({ method, path }) => (method === "GET" && path === SPACES ? { status: 200, body: { items: [], next_cursor: null } } : undefined));
    await render(dialog());
    await type(field("name"), "Field lab");
    await unmount();
    await render(dialog());
    expect(field("name").value).toBe("Field lab");
    expect(field("key").value).toBe("FL");
  });
});
