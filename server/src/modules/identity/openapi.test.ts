import { describe, expect, test } from "bun:test";
import type { z } from "zod";

import { deserializeJsonText, deserializeQuery } from "../../core/index.ts";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import * as access from "./access.ts";
import * as flows from "./flows.ts";
import * as http from "./http.ts";
import { spec } from "./index.ts";
import * as security from "./security.ts";

// The fragment generated from zod is v0.2.5's utoipa document byte for byte (core/testdata/openapi/access.json).
test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));

/** The outcome of a refused input naming exactly `field` (`null`: v0.2.5's serde named no field). */
const refused = (field: string | null): string => (field === null ? "refused" : `refused at ${field}`);

/** The keys an input could name: a JSON object's keys or a query's parameter names. */
function keysOf(input: string): string[] {
  if (input.startsWith("{")) return Object.keys(JSON.parse(input) as object);
  return [...new URLSearchParams(input).keys()];
}

/**
 * The deserializer returns `input` as JSON or refuses it at `field`.
 * The field comes from the error path, or an input key named in the message.
 * The exact wording is not asserted.
 */
function outcome(run: () => unknown, input: string, want: string): string {
  const field = want.startsWith("refused at ") ? want.slice("refused at ".length) : null;
  try {
    return JSON.stringify(run());
  } catch (error) {
    if (field === null) return refused(null);
    const { message, path } = error as Error & { path?: unknown };
    const named =
      typeof path === "string" && path !== ""
        ? [path]
        : [...new Set([...keysOf(input), field])].filter((key) => new RegExp(`\\b${key}\\b`).test(message));
    return named.length === 1 ? refused(named[0] ?? null) : `refused at ${JSON.stringify(named)}`;
  }
}

// Document-only Zod metadata (`.describe()`, `.meta()`) has no effect on serde.
// Missing `#[serde(default)]` fields still default.
// A null `Option` remains `None`.
// Serde's struct names, `Uuid`, `u32`, `usize`, and unit-variant enums accept and reject the same inputs.
// v0.2.5's serde names the missing field or query parameter.
// `serde_json::from_str` names no field for a mistyped body field.
// Axum's `Json` adds that path; access.test.ts and precedence.test.ts check it.
describe("the documented request schemas deserialize as before", () => {
  const bodies: [string, z.ZodType, string, string][] = [
    ["NewRole", access.NewRoleSchema, '{"name":"r","permissions":[]}', '{"name":"r","description":"","permissions":[]}'],
    [
      "NewRole",
      access.NewRoleSchema,
      '{"name":"r","permissions":[],"description":null}',
      refused(null),
    ],
    ["NewRole", access.NewRoleSchema, "1", refused(null)],
    ["RolePatch", access.RolePatchSchema, '{"permissions":["a"],"description":null}', '{"permissions":["a"]}'],
    ["RolePatch", access.RolePatchSchema, '{"permissions":["a"]}', '{"permissions":["a"]}'],
    [
      "RolePatch",
      access.RolePatchSchema,
      '{"permissions":["a"],"description":"d"}',
      '{"description":"d","permissions":["a"]}',
    ],
    ["RolePatch", access.RolePatchSchema, '{"description":"d"}', refused("permissions")],
    ["NewGroup", access.NewGroupSchema, '{"name":"g","parent_id":null}', '{"name":"g"}'],
    [
      "NewGroup",
      access.NewGroupSchema,
      '{"name":"g","parent_id":"0190A0B00000700080000000000000AA"}',
      '{"name":"g","parent_id":"0190a0b0-0000-7000-8000-0000000000aa"}',
    ],
    [
      "NewGroup",
      access.NewGroupSchema,
      '{"name":"g","parent_id":"nope"}',
      refused(null),
    ],
    ["RegisterPasskey", flows.RegisterPasskeySchema, '{"return":null}', "{}"],
    ["RegisterPasskey", flows.RegisterPasskeySchema, "{}", "{}"],
    [
      "RegisterPasskey",
      flows.RegisterPasskeySchema,
      '{"return":1}',
      refused(null),
    ],
    ["CreateHandoff", flows.CreateHandoffSchema, '{"method":{"google":null}}', '{"method":"google"}'],
    [
      "CreateHandoff",
      flows.CreateHandoffSchema,
      '{"method":"x"}',
      refused(null),
    ],
    ["Login", http.LoginSchema, '{"email":"e","password":"p","new_password":null}', '{"email":"e","password":"p"}'],
    [
      "Login",
      http.LoginSchema,
      '{"email":"e","password":"p","new_password":"n"}',
      '{"email":"e","password":"p","new_password":"n"}',
    ],
    ["CreateKey", http.CreateKeySchema, '{"name":"k","scopes":null}', '{"name":"k"}'],
    ["CreateKey", http.CreateKeySchema, '{"name":"k","scopes":["a"]}', '{"name":"k","scopes":["a"]}'],
    [
      "CreateKey",
      http.CreateKeySchema,
      '{"name":"k","scopes":"a"}',
      refused(null),
    ],
    ["Rename", security.RenameSchema, '{"label":null}', refused(null)],
    ["NewPassword", security.NewPasswordSchema, '{"new":"n","current":null}', '{"new":"n"}'],
    ["NewPassword", security.NewPasswordSchema, '{"current":"c"}', refused("new")],
    ["ResetPassword", security.ResetPasswordSchema, '{"password":null,"temporary":null}', "{}"],
    ["ResetPassword", security.ResetPasswordSchema, '{"temporary":false}', '{"temporary":false}'],
    [
      "ResetPassword",
      security.ResetPasswordSchema,
      '{"temporary":"no"}',
      refused(null),
    ],
  ];
  test.each(bodies)("%s %s", (_name, schema, text, want) => {
    expect(outcome(() => deserializeJsonText(text, schema), text, want)).toBe(want);
  });

  const queries: [string, z.ZodType, string, string][] = [
    ["UserQuery", access.UserQuerySchema, "search=a&first=1&max=2", '{"search":"a","first":1,"max":2}'],
    ["UserQuery", access.UserQuerySchema, "", "{}"],
    ["UserQuery", access.UserQuerySchema, "first=-1", refused("first")],
    ["UserQuery", access.UserQuerySchema, "max=4294967296", refused("max")],
    ["ReturnQuery", flows.ReturnQuerySchema, "return=%2Fa", '{"return":"/a"}'],
    ["ReturnQuery", flows.ReturnQuerySchema, "", "{}"],
    [
      "CallbackQuery",
      http.CallbackQuerySchema,
      "code=c&state=s&error=e&kc_action_status=k",
      '{"code":"c","state":"s","error":"e","kc_action_status":"k"}',
    ],
    ["CallbackQuery", http.CallbackQuerySchema, "", "{}"],
    ["PageQuery", security.PageQuerySchema, "limit=5&cursor=c", '{"limit":5,"cursor":"c"}'],
    ["PageQuery", security.PageQuerySchema, "limit=-1", refused("limit")],
    ["PageQuery", security.PageQuerySchema, "", "{}"],
  ];
  test.each(queries)("%s ?%s", (_name, schema, query, want) => {
    expect(outcome(() => deserializeQuery(query, schema), query, want)).toBe(want);
  });
});
