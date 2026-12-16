// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";

import { clearDraft, DRAFT_MAX_CHARS, draftOf, formKey, isSecretName, readDraft, restoreDraft, writeDraft } from "./draft";
import { formFailure } from "./errors";
import { checkField, isEmail, validate } from "./rules";

beforeEach(() => sessionStorage.clear());

describe("drafts", () => {
  it("keeps values per form key and forgets them on clear", () => {
    writeDraft(formKey("people", "add"), { name: "Ada", email: "ada@example.org" });
    writeDraft(formKey("people", "edit", "p1"), { name: "Grace" });
    expect(readDraft("people/add")?.values).toEqual({ name: "Ada", email: "ada@example.org" });
    expect(readDraft("people/edit/p1")?.values).toEqual({ name: "Grace" });
    clearDraft("people/add");
    expect(readDraft("people/add")).toBeNull();
    expect(readDraft("people/edit/p1")).not.toBeNull();
  });

  it("never stores a secret, by flag or by name", () => {
    writeDraft("settings/keys", { label: "CI", password: "hunter22", apiKey: "k-1", client_secret: "s-1", totpCode: "123456", token: "t", spaceKey: "ENG", itemCode: "A-1", passkeyName: "Laptop", pin: "0000", note: "hi" }, new Set(["note"]));
    const raw = sessionStorage.getItem("omz.draft.settings/keys") ?? "";
    for (const secret of ["hunter22", "k-1", "s-1", "123456", "0000", "hi"]) expect(raw).not.toContain(secret);
    expect(readDraft("settings/keys")?.values).toEqual({ label: "CI", spaceKey: "ENG", itemCode: "A-1", passkeyName: "Laptop" });
  });

  it.each([
    ["password", true],
    ["newPassword", true],
    ["api_key", true],
    ["privateKey", true],
    ["recoveryCode", true],
    ["otp", true],
    ["key", false],
    ["code", false],
    ["footprint", false],
    ["tokenId", false],
    ["token_id", false],
    ["apiKeyName", false],
    ["tokenSecret", true],
    ["topic", false],
  ])("isSecretName(%s) is %s", (name, secret) => {
    expect(isSecretName(name)).toBe(secret);
  });

  it("keeps no draft for a form whose fields are all secret", () => {
    writeDraft("auth/new-password", { password: "a", repeat: "b" }, new Set(["repeat"]));
    expect(sessionStorage.getItem("omz.draft.auth/new-password")).toBeNull();
  });

  it("keeps only a chosen file's name", () => {
    const file = new File(["x".repeat(10)], "report.pdf");
    writeDraft("docs/import", { title: "Q3", file });
    expect(readDraft("docs/import")).toEqual({ values: { title: "Q3" }, files: { file: "report.pdf" } });
  });

  it("leaves out the largest values past the cap and keeps the rest", () => {
    const stored = draftOf({ title: "Short", body: "x".repeat(DRAFT_MAX_CHARS) });
    expect(stored?.v).toEqual({ title: "Short" });
  });

  it("restores only fields the form has, with values of the same kind", () => {
    const initial = { name: "", count: "1", on: false, tags: [] as string[], supplier: null as { id: string } | null };
    const draft = { values: { name: "Ada", count: 3, on: true, tags: ["a"], supplier: { id: "S1" }, gone: "x" }, files: {} };
    expect(restoreDraft(initial, draft)).toEqual({ name: "Ada", count: "1", on: true, tags: ["a"], supplier: { id: "S1" } });
  });

  it("ignores a draft that does not parse", () => {
    sessionStorage.setItem("omz.draft.bad", "{not json");
    expect(readDraft("bad")).toBeNull();
  });
});

describe("rules", () => {
  it("checks required, length, format and range in that order", () => {
    const rules = {
      name: { required: true, maxLength: 5 },
      email: { required: true, format: "email" as const },
      size: { min: 1, max: 10 },
      agree: { required: true, label: "The terms" },
    };
    expect(validate({ name: " ", email: "", size: "", agree: false }, rules)).toEqual({
      name: "Name is required.",
      email: "Email is required.",
      agree: "Check the terms to go on.",
    });
    expect(validate({ name: "Adelaide", email: "a@b", size: "11", agree: true }, rules)).toEqual({
      name: "Name can be at most 5 characters.",
      email: "Enter an email address like name@example.com.",
      size: "Size can be at most 10.",
    });
    expect(validate({ name: "Ada", email: "ada@example.org", size: "3", agree: true }, rules)).toEqual({});
  });

  it("counts characters as the server does", () => {
    expect(checkField("name", "😀😀", { maxLength: 2 }, {})).toBeNull();
  });

  it("reads email addresses as the server does", () => {
    expect(isEmail("ada@example.org")).toBe(true);
    for (const bad of ["ada@", "@example.org", "a@b@c.org", "ada @example.org", "ada@localhost"]) expect(isEmail(bad)).toBe(false);
  });

  it("runs a custom check once the value is given", () => {
    const rule = { check: (value: unknown) => (value === "taken" ? "Already used." : null) };
    expect(checkField("key", "taken", rule, {})).toBe("Already used.");
    expect(checkField("key", "", rule, {})).toBeNull();
  });
});

describe("server failures", () => {
  const known = new Set(["name", "departmentId"]);

  it("puts error.fields on their fields, renamed where the form calls them otherwise", () => {
    const failure = formFailure({ code: "invalid_body", message: "bad", fields: { department_id: "is not a department", name: "is required" } }, known, { fields: { department_id: "departmentId" } });
    expect(failure).toEqual({ fields: { departmentId: "Is not a department.", name: "Is required." }, message: null });
  });

  it("keeps a field the form does not have in the message", () => {
    const failure = formFailure({ code: "erp_invalid", message: "Check the fields", fields: { currency: "unknown" } }, known);
    expect(failure.fields).toEqual({});
    expect(failure.message).toBe("Check the fields. Currency: unknown.");
  });

  it("maps a code to its field when the answer names none, with a hint written for people", () => {
    const failure = formFailure({ code: "already_exists", message: "a record with this key already exists" }, known, { codes: { already_exists: "name" } });
    expect(failure).toEqual({ fields: { name: "A record with this key already exists." }, message: null });
    const hinted = formFailure({ code: "database_no_create", message: "the user may not create databases", hint: "Grant CREATEDB" }, known, { codes: { database_no_create: "name" } });
    expect(hinted.fields.name).toBe("The user may not create databases. Grant CREATEDB.");
    const generic = formFailure({ code: "invalid_name", message: "bad", hint: "Check the request against the API reference." }, known, { codes: { invalid_name: "name" } });
    expect(generic.fields.name).toBe("Bad.");
  });

  it("says the entries are kept when the server cannot be reached", () => {
    expect(formFailure({ code: "network_error", message: "fetch failed" }, known).message).toMatch(/Your entries are still here/);
  });
});
