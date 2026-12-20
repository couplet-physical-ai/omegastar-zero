import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { z } from "zod";

import {
  deserializeJsonText,
  deserializeQuery,
  jsonBody,
  newId,
  type OmzEnv,
  onError,
  queryParams,
} from "../../core/index.ts";
import {
  AcceptInviteSchema,
  CreatePersonSchema,
  DepartmentWriteSchema,
  EmailWriteSchema,
  GroupMetadataUpdateSchema,
  InviteOptionsSchema,
  InviteTokenSchema,
  ListParamsSchema,
  NewPerson,
  naiveDateFromPg,
  naiveDateToPg,
  PasswordKind,
  type Person,
  serializeCreatedPerson,
  TeamWriteSchema,
  UpdatePersonSchema,
} from "./model.ts";
import { openapi } from "./openapi.ts";

/// `serde_json::from_value::<T>(json!(...))` of a value.
function fromValue<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  return deserializeJsonText(JSON.stringify(value), schema);
}

function create(body: unknown) {
  return NewPerson.from(fromValue(CreatePersonSchema, body));
}

describe("model", () => {
  test("openapi_schema_serializes_recursive_org_nodes", () => {
    const serialized = JSON.stringify(openapi());
    expect(serialized).toContain("OrgNode");
  });

  test("people_added_with_a_password_can_sign_in_with_it", () => {
    const request = fromValue(CreatePersonSchema, {
      name: "Ada Example",
      email: "ada@example.com",
      password: "correct-horse-42",
    });
    const person = NewPerson.from(request);
    expect(person.password_kind).toBe(PasswordKind.Permanent);
    expect(person.password?.expose()).toBe("correct-horse-42");
  });

  test("a_blank_department_or_title_means_none", () => {
    for (const blank of ["", "   ", "\t\n"]) {
      const person = create({
        name: "Ada Example",
        email: "ada@example.com",
        title: blank,
        department: blank,
      });
      expect(person.department).toBeUndefined();
      expect(person.department_id).toBeUndefined();
      expect(person.title).toBeUndefined();
    }
    const person = create({
      name: "Ada Example",
      email: "ada@example.com",
      title: "Engineer",
      department: "Research",
    });
    expect(person.department).toBe("Research");
    expect(person.title).toBe("Engineer");
  });

  test("department_id_is_accepted_on_create_and_wins_over_a_name", () => {
    const id = newId();
    const byId = create({ name: "Ada Example", email: "ada@example.com", department_id: id });
    expect(byId.department_id).toBe(id);
    expect(byId.department).toBeUndefined();
    const both = create({
      name: "Ada Example",
      email: "ada@example.com",
      department: "Research",
      department_id: id,
    });
    expect(both.department_id).toBe(id);
    expect(both.department).toBeUndefined();
  });
});

// The tests check request parity for the structs in model.rs (no Rust counterpart).
// Each input is rejected by axum 0.8.9's `Json` or `Query` when it does not fit a Rust struct.
// Core's extractors read those requests. Tests pin refusal, HTTP status, `error.code`, and the field path in the message.
// They also pin the `contract/errors.md` error shape. Parser wording comes from the library and is not pinned.

const U = "0190f0a8-1c2b-7d3e-8f40-123456789abc";
const UU = U.toUpperCase();
/// Status and `error.code` of a refusal.
type Outcome = readonly [400 | 422, "bad_request" | "invalid_body"];
/// The body is not JSON.
const SYNTAX: Outcome = [400, "bad_request"];
/// The JSON does not fit the struct.
const DATA: Outcome = [422, "invalid_body"];
/// The query string does not fit the struct.
const QUERY: Outcome = [400, "bad_request"];

const BODIES: Record<string, z.ZodType> = {
  CreatePerson: CreatePersonSchema,
  UpdatePerson: UpdatePersonSchema,
  DepartmentWrite: DepartmentWriteSchema,
  TeamWrite: TeamWriteSchema,
  GroupMetadataUpdate: GroupMetadataUpdateSchema,
  EmailWrite: EmailWriteSchema,
  InviteToken: InviteTokenSchema,
  AcceptInvite: AcceptInviteSchema,
};
const QUERIES: Record<string, z.ZodType> = { ListParams: ListParamsSchema, InviteOptionsQ: InviteOptionsSchema };

/// A router that reads each struct with core's `jsonBody` (POST) or `queryParams` (GET), as the handlers do.
const app = new Hono<OmzEnv>();
app.onError(onError);
app.post("/api/v1/test/:type", async (c) => {
  await jsonBody(c, BODIES[c.req.param("type")] as z.ZodType);
  return c.body(null, 204);
});
app.get("/api/v1/test/:type", (c) => {
  queryParams(c, QUERIES[c.req.param("type")] as z.ZodType);
  return c.body(null, 204);
});

/// The field path is the rejection's sole `error.fields` key, if present.
/// Otherwise, it is the `path: ` prefix in the message after the extractor's `…: ` prefix.
/// Examples are `invite.expires_in_days` and `roles[1]`. A whole-body rejection uses `null`.
function fieldOf(error: { message: string; fields?: Record<string, string> }): string | null {
  const keys = Object.keys(error.fields ?? {});
  if (keys.length === 1) return keys[0] ?? null;
  const detail = error.message.slice(error.message.indexOf(": ") + 2);
  return /^((?:[A-Za-z_]\w*)(?:\.[A-Za-z_]\w*|\[\d+\])*): /.exec(detail)?.[1] ?? null;
}

/// `[status, error.code, field]` of a request the extractor rejects, or `accepted`.
async function rejection(type: string, input: string): Promise<"accepted" | [number, string, string | null]> {
  const response =
    type in QUERIES
      ? await app.request(`/api/v1/test/${type}?${input}`)
      : await app.request(`/api/v1/test/${type}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: input,
        });
  if (response.status === 204) return "accepted";
  const error = ((await response.json()) as { error: { code: string; message: string; fields?: Record<string, string> } })
    .error;
  return [response.status, error.code, fieldOf(error)];
}

/// [struct, body or query, status and code, v0.2.5's field path (`null` for the whole body)].
const REJECTED: [string, string, Outcome, string | null][] = [
  ["CreatePerson", "{", SYNTAX, null],
  ["CreatePerson", "", SYNTAX, null],
  ["CreatePerson", "1", DATA, null],
  ["CreatePerson", "[]", DATA, null],
  ["CreatePerson", "null", DATA, null],
  ["CreatePerson", "{}", DATA, null],
  ["CreatePerson", '{"email":"a@b.c"}', DATA, null],
  ["CreatePerson", '{"name":"A"}', DATA, null],
  ["CreatePerson", '{"name":"A","email":"a@b.c","nope":1}', DATA, "nope"],
  ["CreatePerson", '{"nope":1,"name":"A","email":"a@b.c"}', DATA, "nope"],
  ["CreatePerson", '{"name":"A","name":"B","email":"a@b.c"}', DATA, null],
  ["CreatePerson", '{"name":"A","email":"a@b.c","roles":null}', DATA, "roles"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","roles":["x",1]}', DATA, "roles[1]"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","team_ids":["x"]}', DATA, "team_ids[0]"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","team_ids":[1]}', DATA, "team_ids[0]"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","team_ids":null}', DATA, "team_ids"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","manager_id":""}', DATA, "manager_id"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":-1}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":4294967296}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":18446744073709551615}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":7.0}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":7e0}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":-0}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":1.5}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"expires_in_days":"7"}}', DATA, "invite.expires_in_days"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"x":1}}', DATA, "invite.x"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":[]}', DATA, "invite"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":1}', DATA, "invite"],
  ["CreatePerson", '{"name":"A","email":"a@b.c","invite":{"email_editable":"yes"}}', DATA, "invite.email_editable"],
  ["CreatePerson", '{"name":"A","email":"a@b.c"} x', SYNTAX, null],
  ["CreatePerson", '{"name":"A","email":"a@b.c",}', SYNTAX, null],
  ["CreatePerson", '{"name":1}', DATA, "name"],
  ["CreatePerson", "{\n  \"name\": 1\n}", DATA, "name"],
  ["CreatePerson", '["A","a@b.c"]', DATA, null],
  ["CreatePerson", '["A"]', DATA, null],
  ["UpdatePerson", '{"department_id":null,"manager_id":"x"}', DATA, "manager_id"],
  ["UpdatePerson", '{"manager_id":1}', DATA, "manager_id"],
  ["UpdatePerson", '{"manager_id":[]}', DATA, "manager_id"],
  ["UpdatePerson", `{"manager_id":"${U}","manager_id":null}`, DATA, null],
  ["UpdatePerson", '{"start_date":"2026-02-30"}', DATA, "start_date"],
  ["UpdatePerson", '{"start_date":"2026-13-01"}', DATA, "start_date"],
  ["UpdatePerson", '{"start_date":"2026-01"}', DATA, "start_date"],
  ["UpdatePerson", '{"start_date":"2026/01/01"}', DATA, "start_date"],
  ["UpdatePerson", '{"start_date":"2026-01-01T"}', DATA, "start_date"],
  ["UpdatePerson", '{"start_date":"x"}', DATA, "start_date"],
  ["UpdatePerson", '{"start_date":20260101}', DATA, "start_date"],
  ["UpdatePerson", '{"nope":1}', DATA, "nope"],
  ["UpdatePerson", '{"bio":true}', DATA, "bio"],
  ["UpdatePerson", "[]", DATA, null],
  ["UpdatePerson", '["A"]', DATA, null],
  ["DepartmentWrite", "{}", DATA, null],
  ["DepartmentWrite", '{"name":1}', DATA, "name"],
  ["DepartmentWrite", '{"name":"Ops","lead_id":"x"}', DATA, "lead_id"],
  ["DepartmentWrite", '{"name":"Ops","extra":1}', DATA, "extra"],
  ["DepartmentWrite", "1", DATA, null],
  ["TeamWrite", "1", DATA, null],
  ["TeamWrite", '{"name":"Ops","extra":1}', DATA, "extra"],
  ["GroupMetadataUpdate", "{}", DATA, null],
  ["GroupMetadataUpdate", '{"description":null}', DATA, "description"],
  ["GroupMetadataUpdate", '{"description":"d","name":"x"}', DATA, "name"],
  ["EmailWrite", "{}", DATA, null],
  ["EmailWrite", '{"email":1}', DATA, "email"],
  ["EmailWrite", '{"email":"a@b.c","x":1}', DATA, "x"],
  ["EmailWrite", "1", DATA, null],
  ["InviteToken", "{}", DATA, null],
  ["InviteToken", '{"token":1}', DATA, "token"],
  ["InviteToken", '{"token":"t","x":1}', DATA, "x"],
  ["InviteToken", "1", DATA, null],
  ["AcceptInvite", "{}", DATA, null],
  ["AcceptInvite", '{"token":"t"}', DATA, null],
  ["AcceptInvite", '{"token":"t","password":"p","new_password":5}', DATA, "new_password"],
  ["AcceptInvite", '{"password":"p","x":1}', DATA, "x"],
  ["AcceptInvite", "1", DATA, null],
  ["ListParams", "limit=-1", QUERY, "limit"],
  ["ListParams", "limit=", QUERY, "limit"],
  ["ListParams", "limit=4294967296", QUERY, "limit"],
  ["ListParams", "limit=1&limit=2", QUERY, null],
  ["ListParams", "active=1", QUERY, "active"],
  ["ListParams", "active=", QUERY, "active"],
  ["ListParams", "team_id=", QUERY, "team_id"],
  ["ListParams", "team_id=x", QUERY, "team_id"],
  ["ListParams", "manager_id=zz&limit=x", QUERY, "manager_id"],
  ["ListParams", "limit=x&manager_id=zz", QUERY, "limit"],
  ["ListParams", "cursor=a&cursor=b", QUERY, null],
  ["InviteOptionsQ", "days=1", QUERY, "days"],
  ["InviteOptionsQ", "expires_in_days=7.0", QUERY, "expires_in_days"],
  ["InviteOptionsQ", "expires_in_days=abc", QUERY, "expires_in_days"],
  ["InviteOptionsQ", "email_editable=yes", QUERY, "email_editable"],
  ["InviteOptionsQ", "expires_in_days=", QUERY, "expires_in_days"],
  ["InviteOptionsQ", "x=1&expires_in_days=abc", QUERY, "x"],
];

describe("serde parity", () => {
  test("rejections_match_axum", async () => {
    for (const [type, input, [status, code], field] of REJECTED) {
      expect([type, input, await rejection(type, input)]).toEqual([type, input, [status, code, field]]);
    }
  });

  test("create_person_defaults_options_and_uuid_forms", () => {
    expect(fromValue(CreatePersonSchema, { name: "A", email: "a@b.c" })).toEqual({
      name: "A",
      email: "a@b.c",
      roles: [],
      team_ids: [],
    });
    // `#[serde(default)]` gives every request its own empty list.
    const first = fromValue(CreatePersonSchema, { name: "A", email: "a@b.c" });
    first.roles.push("x");
    expect(fromValue(CreatePersonSchema, { name: "A", email: "a@b.c" }).roles).toEqual([]);
    const parsed = fromValue(CreatePersonSchema, {
      name: "A",
      email: "a@b.c",
      password: null,
      title: null,
      manager_id: `URN:uuid:${U}`,
      department_id: `{${UU}}`,
      team_ids: [UU, U.replaceAll("-", "")],
    });
    // `Uuid` displays lower-case and hyphenated, whatever form came in; `None` is left out.
    expect(parsed).toEqual({ name: "A", email: "a@b.c", roles: [], department_id: U, team_ids: [U, U], manager_id: U });
    expect(Object.keys(parsed)).toEqual(["name", "email", "roles", "department_id", "team_ids", "manager_id"]);
    const invite = fromValue(CreatePersonSchema, {
      name: "A",
      email: "a@b.c",
      invite: { expires_in_days: 7, email_editable: true },
    });
    expect(invite.invite).toEqual({ expires_in_days: 7, email_editable: true });
    expect(fromValue(CreatePersonSchema, { name: "A", email: "a@b.c", invite: {} }).invite).toEqual({});
  });

  test("update_person_keeps_null_relationships_and_drops_null_fields", () => {
    expect(fromValue(UpdatePersonSchema, {})).toEqual({});
    // `deserialize_nullable`: missing is unchanged, `null` clears, a value sets.
    expect(fromValue(UpdatePersonSchema, { manager_id: null })).toEqual({ manager_id: null });
    expect(fromValue(UpdatePersonSchema, { department_id: null, manager_id: UU })).toEqual({
      department_id: null,
      manager_id: U,
    });
    const update = fromValue(UpdatePersonSchema, { name: null, title: "T", start_date: null });
    expect(update).toEqual({ title: "T" });
    expect("name" in update || "manager_id" in update || "department_id" in update).toBe(false);
  });

  test("update_person_dates_follow_chrono", () => {
    expect(fromValue(UpdatePersonSchema, { start_date: "2026-03-01" })).toEqual({ start_date: "2026-03-01" });
    expect(fromValue(UpdatePersonSchema, { start_date: " 2026 - 3 -1 " })).toEqual({ start_date: "2026-03-01" });
    expect(fromValue(UpdatePersonSchema, { start_date: "+12345-01-01" })).toEqual({ start_date: "+12345-01-01" });
    expect(naiveDateToPg("+12345-01-01")).toBe("12345-01-01");
    expect(naiveDateToPg("-0043-03-15")).toBe("0044-03-15 BC");
    expect(naiveDateFromPg("12345-01-01")).toBe("+12345-01-01");
    expect(naiveDateFromPg("0044-03-15 BC")).toBe("-0043-03-15");
    expect(naiveDateFromPg("0001-01-01 BC")).toBe("0000-01-01");
  });

  test("other_bodies_read_their_fields", () => {
    expect(fromValue(GroupMetadataUpdateSchema, { description: "d", lead_id: null })).toEqual({ description: "d" });
    expect(fromValue(DepartmentWriteSchema, { name: "Ops", lead_id: UU })).toEqual({ name: "Ops", lead_id: U });
    expect(fromValue(TeamWriteSchema, { name: "Ops", description: "d" })).toEqual({ name: "Ops", description: "d" });
    expect(fromValue(EmailWriteSchema, { email: "a@b.c" })).toEqual({ email: "a@b.c" });
    expect(fromValue(InviteTokenSchema, { token: "t" }).token.expose()).toBe("t");
    const accept = fromValue(AcceptInviteSchema, { token: "t", password: "p", new_password: null });
    expect([accept.token.expose(), accept.password.expose(), "new_password" in accept, "email" in accept]).toEqual([
      "t",
      "p",
      false,
      false,
    ]);
    const chosen = fromValue(AcceptInviteSchema, { token: "t", password: "p", email: "e", new_password: "n" });
    expect([chosen.email, chosen.new_password?.expose()]).toEqual(["e", "n"]);
  });

  test("query_params_follow_serde_urlencoded", () => {
    // `Query<T>` over the raw query string, as `queryParams` reads it.
    expect(deserializeQuery("q=a&limit=%2B5&active=true&other=x", ListParamsSchema)).toEqual({
      q: "a",
      active: true,
      limit: 5,
    });
    expect(deserializeQuery(`team_id=${UU}&q`, ListParamsSchema)).toEqual({ q: "", team_id: U });
    expect(deserializeQuery("expires_in_days=3&email_editable=false", InviteOptionsSchema)).toEqual({
      expires_in_days: 3,
      email_editable: false,
    });
    expect(deserializeQuery("", InviteOptionsSchema)).toEqual({});
  });

  test("created_person_flattens_in_field_order", () => {
    const person: Person = {
      id: "i",
      email: "e",
      secondary_emails: [],
      name: "n",
      title: null,
      department_id: null,
      team_ids: [],
      manager_id: null,
      phone: null,
      location: null,
      timezone: null,
      pronouns: null,
      bio: null,
      status_text: null,
      status_emoji: null,
      start_date: null,
      provisioning_status: "ready",
      active: true,
      joined_at: null,
      invite: null,
      created_at: "c",
      updated_at: "u",
    };
    const keys = Object.keys(serializeCreatedPerson({ person, invite_link: null }));
    expect(keys.at(-1)).toBe("invite_link");
    expect(keys.at(-2)).toBe("updated_at");
    expect(keys.length).toBe(23);
  });
});
