//! The module's OpenAPI fragment (Rust `PasswordsApi::openapi()`), generated from zod. The module reads no
//! request body or query: its only input is the `{id}` path segment, so every schema here describes an answer.

import { z } from "zod";

import { moduleOpenApi, OpenApiRegistry, type OpenApi } from "../../core/index.ts";
import { Account } from "./admin.ts";
import type { Member, Members, Status } from "./api.ts";

const registry = new OpenApiRegistry();

const AccountSchema = registry.register(
  "Account",
  z
    .enum([Account.None, Account.Invited, Account.Registered, Account.Disabled])
    .openapi({ description: "Where a person's vault account stands." }) satisfies z.ZodType<Account>,
);

const MemberSchema = registry.register(
  "Member",
  z
    .object({
      id: z.string().describe("Vaultwarden's user id."),
      email: z.string(),
      name: z.string(),
      account: AccountSchema,
      in_shared: z.boolean(),
      shared_admin: z.boolean().describe("Whether they are an owner or admin of `Shared`, and so let people in."),
    })
    .describe("A vault account, as admins see it when they confirm members of `Shared`.") satisfies z.ZodType<Member>,
);

const MembersSchema = registry.register(
  "Members",
  z.object({
    items: z.array(MemberSchema),
    next_cursor: z.string().nullable().optional(),
    shared_org_id: z.string().nullable().optional(),
  }),
);

// v0.2.5's merged document also has another module's `Status`; this fragment keeps its own, as utoipa wrote it.
const StatusSchema = registry.register(
  "Status",
  z
    .object({
      email: z.string().describe("The email the vault account uses."),
      account: AccountSchema,
      in_shared: z.boolean().describe("Whether the caller is a confirmed member of `Shared`."),
      can_admin: z.boolean().describe("Whether the caller may create `Shared` and confirm its members."),
      shared_admin: z
        .boolean()
        .describe("Whether the caller is an owner or admin of `Shared` in the vault, and so can confirm members now."),
      shared_org_id: z
        .string()
        .nullable()
        .describe("Id of the `Shared` organization; null until an admin creates it.")
        .optional(),
    })
    .describe("The caller's vault account and the `Shared` organization."),
);

/// Compiles only when every `T` the handlers answer with is a value `S` describes (the schema may be looser:
/// utoipa left the nullable fields out of `required`).
type Describes<S extends z.ZodType, T extends z.output<S>> = [S, T];
export type AnswerSchemas = [Describes<typeof MembersSchema, Members>, Describes<typeof StatusSchema, Status>];

const json = <T extends z.ZodType>(schema: T) => ({ "application/json": { schema } });

/// The `{id}` of the member routes.
const MemberId = z.object({
  id: z.string().openapi({ param: { description: "The vault account's id, from passwords.members" } }),
});

registry.registerPath({
  method: "post",
  path: "/api/v1/passwords/enroll",
  tags: ["passwords"],
  summary: "Create your vault account invite so you can choose a master password",
  operationId: "passwords.enroll",
  responses: {
    "200": { description: "The account after enrolling", content: json(StatusSchema) },
    "400": { description: "Called with an API key instead of a session" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/passwords/members",
  tags: ["passwords"],
  summary: "List vault accounts and whether each one is in the Shared vault",
  operationId: "passwords.members",
  responses: {
    "200": { description: "Vault accounts by email", content: json(MembersSchema) },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/passwords/members/{id}",
  tags: ["passwords"],
  summary: "Delete a person's vault account and every item in their personal vault; they can enroll again (admin)",
  operationId: "passwords.unenroll",
  request: { params: MemberId },
  responses: {
    "200": { description: "The vault accounts left", content: json(MembersSchema) },
    "404": { description: "No such vault account" },
    "409": { description: "last_shared_admin: they are the last admin of the Shared vault" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/passwords/members/{id}/shared",
  tags: ["passwords"],
  summary: "Take a person out of the Shared vault, invited or confirmed; their own vault stays (admin)",
  operationId: "passwords.shared_remove",
  request: { params: MemberId },
  responses: {
    "200": { description: "The vault accounts after the change", content: json(MembersSchema) },
    "404": { description: "No such vault account" },
    "409": { description: "not_in_shared: they are not in Shared; last_shared_admin: they are its last admin" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/passwords/members/{id}/shared-admin",
  tags: ["passwords"],
  summary: "Make an admin of the Shared vault a plain member again (admin)",
  operationId: "passwords.shared_admin_remove",
  request: { params: MemberId },
  responses: {
    "200": { description: "The vault accounts after the change", content: json(MembersSchema) },
    "404": { description: "No such vault account" },
    "409": { description: "not_shared_admin: they do not manage Shared; last_shared_admin: they are its last admin" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/passwords/shared-admin",
  tags: ["passwords"],
  summary: "Make yourself an admin of the Shared vault so you can let people in (passwords admins already in Shared)",
  operationId: "passwords.shared_admin",
  responses: {
    "200": { description: "Your vault account, now an admin of Shared", content: json(StatusSchema) },
    "409": { description: "You are not in the Shared vault yet" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/passwords/status",
  tags: ["passwords"],
  summary: "Show your vault account state and the Shared vault",
  operationId: "passwords.status",
  responses: {
    "200": { description: "Vault account state", content: json(StatusSchema) },
    "400": { description: "Called with an API key instead of a session" },
  },
});

/// The module's operations, as the Rust crate's utoipa document (`PasswordsApi::openapi()`) wrote them.
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-vault",
    description: "Omegastar Zero Passwords module",
    tags: [{ name: "passwords", description: "End-to-end encrypted password vault" }],
  });
}
