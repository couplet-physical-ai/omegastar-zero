import { describe, expect, test } from "bun:test";

import { deserializeJsonText, newId, OmzError } from "../../core/index.ts";
import { CreatePersonSchema, type NewPerson, PasswordKind, type UpdatePerson, UpdatePersonSchema } from "./model.ts";
import { createRequest, onlySelfFields, validateGroupName, validateNewPerson, validateUpdate } from "./validation.ts";

/// `serde_json::from_value::<CreatePerson>(json!(...))`.
function createBody(value: unknown) {
  return deserializeJsonText(JSON.stringify(value), CreatePersonSchema);
}

/// `serde_json::from_value::<UpdatePerson>(json!(...))`.
function updateBody(value: unknown) {
  return deserializeJsonText(JSON.stringify(value), UpdatePersonSchema);
}

function person(name: string, email: string): NewPerson {
  return {
    name,
    email,
    password: undefined,
    password_kind: PasswordKind.Temporary,
    roles: [],
    title: undefined,
    department: undefined,
    department_id: undefined,
    team_ids: [],
    manager_id: undefined,
  };
}

/// The code and fields of an `Error::Invalid`.
function invalid(run: () => unknown): [string, Record<string, string>] {
  try {
    const value = run();
    throw new Error(`expected an invalid field, got ${JSON.stringify(value)}`);
  } catch (error) {
    if (error instanceof OmzError && error.kind === "invalid") {
      return [error.code ?? "", error.fields ?? {}];
    }
    throw error;
  }
}

function one(field: string, text: string): Record<string, string> {
  return { [field]: text };
}

function message(run: () => unknown): string {
  const [code, fields] = invalid(run);
  expect(code).toBe("invalid_group_name");
  return Object.values(fields)[0] ?? "";
}

function long(max: number): string {
  return "x".repeat(max + 1);
}

function ok(run: () => unknown): boolean {
  run();
  return true;
}

describe("validation", () => {
  test("create_validation_normalizes_name_and_email_and_rejects_invalid_inputs", () => {
    const normalized = validateNewPerson(person(" Ada Lovelace ", " ADA@example.org "));
    expect(normalized.name).toBe("Ada Lovelace");
    expect(normalized.email).toBe("ada@example.org");
    expect(invalid(() => validateNewPerson(person("  ", "a@example.org")))).toEqual([
      "invalid_name",
      one("name", "A name is required"),
    ]);
    expect(invalid(() => validateNewPerson(person("A", "bad")))).toEqual([
      "invalid_email",
      one("email", "Enter an email address like name@example.org"),
    ]);
    expect(invalid(() => validateNewPerson(person("A", " ")))).toEqual([
      "invalid_email",
      one("email", "An email address is required"),
    ]);
    const withDepartment = person("Ada", "ada@example.org");
    withDepartment.department = " Research ";
    expect(validateNewPerson(withDepartment).department).toBe("Research");
  });

  test("create_with_a_blank_department_succeeds_without_a_department", () => {
    for (const blank of ["", "  "]) {
      const created = createRequest(
        createBody({
          name: "Ada Lovelace",
          email: "ada@example.org",
          title: "",
          department: blank,
        }),
      );
      expect(created.department).toBeUndefined();
      expect(created.department_id).toBeUndefined();
      expect(created.title).toBeUndefined();
    }
    const direct = person("Ada", "ada@example.org");
    direct.department = " ";
    direct.title = "";
    const validated = validateNewPerson(direct);
    expect(validated.department).toBeUndefined();
    expect(validated.title).toBeUndefined();
  });

  test("a_bad_department_name_names_the_department_field", () => {
    const slashed = person("Ada", "ada@example.org");
    slashed.department = "a/b";
    expect(invalid(() => validateNewPerson(slashed))).toEqual([
      "invalid_group_name",
      one("department", "A name cannot contain a slash"),
    ]);
  });

  test("create_takes_a_department_id", () => {
    const id = newId();
    const created = createRequest(
      createBody({ name: "Ada Lovelace", email: "ada@example.org", department_id: id }),
    );
    expect(created.department_id).toBe(id);
    expect(created.department).toBeUndefined();
  });

  test("create_and_update_enforce_text_and_email_boundaries", () => {
    const maxEmail = `${"x".repeat(316)}@a.b`;
    expect(ok(() => validateNewPerson(person("n".repeat(200), maxEmail)))).toBe(true);

    const tooLongEmail = `${"x".repeat(317)}@a.b`;
    const invalidEmails = [tooLongEmail, "a b@example.org", "a@@example.org", "@example.org", "a@", "a@example"];
    for (const email of invalidEmails) {
      const [code, fields] = invalid(() => validateNewPerson(person("A", email)));
      expect([code, Object.keys(fields)]).toEqual(["invalid_email", ["email"]]);
    }
    expect(invalid(() => validateNewPerson(person("n".repeat(201), "a@example.org")))).toEqual([
      "invalid_name",
      one("name", "Use at most 200 characters"),
    ]);
    const longTitle = person("A", "a@example.org");
    longTitle.title = "t".repeat(201);
    expect(invalid(() => validateNewPerson(longTitle))).toEqual([
      "invalid_title",
      one("title", "Use at most 200 characters"),
    ]);
    expect(ok(() => validateUpdate({ phone: "p".repeat(80) }))).toBe(true);
    expect(invalid(() => validateUpdate({ phone: "p".repeat(81) }))).toEqual([
      "invalid_phone",
      one("phone", "Use at most 80 characters"),
    ]);
  });

  test("every_profile_field_names_itself_when_too_long", () => {
    const cases: [string, UpdatePerson][] = [
      ["location", { location: long(200) }],
      ["timezone", { timezone: long(100) }],
      ["pronouns", { pronouns: long(60) }],
      ["bio", { bio: long(4000) }],
      ["status_text", { status_text: long(140) }],
      ["status_emoji", { status_emoji: long(32) }],
      ["title", { title: long(200) }],
      ["name", { name: " " }],
    ];
    for (const [field, update] of cases) {
      const [code, fields] = invalid(() => validateUpdate(update));
      expect(code).toBe(`invalid_${field}`);
      expect(Object.keys(fields)).toEqual([field]);
    }
  });

  test("update_requires_a_field_and_limits_self_service_fields", () => {
    let caught: unknown;
    try {
      validateUpdate({});
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof OmzError && caught.kind === "bad_request" && caught.code === "empty_update").toBe(true);
    const selfUpdate: UpdatePerson = { phone: "555-0100" };
    expect(ok(() => validateUpdate(selfUpdate))).toBe(true);
    expect(onlySelfFields(selfUpdate)).toBe(true);
    const adminUpdate: UpdatePerson = { manager_id: newId() };
    expect(onlySelfFields(adminUpdate)).toBe(false);
  });

  test("nullable_relationship_fields_distinguish_missing_null_and_values", () => {
    const absent = updateBody({});
    const cleared = updateBody({ department_id: null });
    const value = newId();
    const set = updateBody({ manager_id: value });
    expect(absent.department_id).toBeUndefined();
    expect(cleared.department_id).toBeNull();
    expect(set.manager_id).toBe(value);
  });

  test("group_names_cannot_escape_the_group_path", () => {
    expect(ok(() => validateGroupName("name", "Research"))).toBe(true);
    expect(ok(() => validateGroupName("name", "g".repeat(100)))).toBe(true);
    expect(message(() => validateGroupName("name", ""))).toBe("A name is required");
    expect(message(() => validateGroupName("name", "   "))).toBe("A name is required");
    expect(message(() => validateGroupName("name", "g".repeat(101)))).toBe("A name can be at most 100 characters");
    expect(message(() => validateGroupName("name", "a/b"))).toBe("A name cannot contain a slash");
    for (const name of ["", " /teams/other", "a/b"]) {
      const [code, fields] = invalid(() => validateGroupName("name", name));
      expect([code, Object.keys(fields)]).toEqual(["invalid_group_name", ["name"]]);
    }
  });
});

// String semantics the checks depend on (no Rust counterpart).
describe("rust string semantics", () => {
  test("lengths_count_scalars_and_trimming_follows_rust", () => {
    // 200 astral characters are 400 UTF-16 units but 200 chars: a valid name.
    expect(ok(() => validateNewPerson(person("😀".repeat(200), "a@example.org")))).toBe(true);
    // Trimming is `String.prototype.trim`. EDGE: Rust's `str::trim` kept U+FEFF (a name of it alone was valid)
    // and dropped U+0085 (a name of it alone was blank); JS does the opposite.
    expect(invalid(() => validateNewPerson(person("\uFEFF", "a@example.org")))[0]).toBe("invalid_name");
    expect(validateNewPerson(person("\u0085", "a@example.org")).name).toBe("\u0085");
    expect(invalid(() => validateNewPerson(person("\u3000 \t", "a@example.org")))[0]).toBe("invalid_name");
    // A group name is limited in UTF-8 bytes.
    expect(message(() => validateGroupName("name", "é".repeat(51)))).toBe("A name can be at most 100 characters");
  });
});
